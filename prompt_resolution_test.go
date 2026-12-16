package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// Read through the wire contract, not the ledger's internal representation.
type promptWire struct {
	ID, AttentionID, PromptID, Kind, AttentionState string
	Obs, ResolvedObs, AttentionObs                  int64
	Pending, Unavailable, NeedsAttention            bool
}

type promptRig struct {
	t    *testing.T
	s    *server
	se   sessionInfo
	seen map[string]*sessWatch
}

func composer(t *testing.T) string { return mustRead(t, "testdata/claude/askq-multi-submitted.txt") }

func newPromptRig(t *testing.T, tool string) *promptRig {
	t.Helper()
	s, se, _ := observationFixture(t, tool)
	s.pulse = nil
	se.TmuxSession = se.ID
	se.Status = "waiting"
	s.lists.m[s.cfg.profile].sessions[0] = se
	t.Setenv("PROMPT_DIR", se.Path)
	s.cfg.tmuxBin, _ = fakeTmux(t, `cd "$PROMPT_DIR" || exit 1
case "$1" in
 list-panes) if test -f fault; then echo 'error connecting to fake' >&2; exit 1; fi; cat names;;
 display-message|capture-pane) if [ "$1" = display-message ]; then if test -f meta; then cat meta; else echo "100 %1 1"; fi; fi
   cat pane || exit 1
   if mkdir block/first 2>/dev/null; then
     while test ! -f release; do sleep 0.01; done
   elif test -d block; then touch second; fi;;
 *) exit 1;;
esac`)
	pm, err := newPushManager(se.Path, "")
	if err != nil {
		t.Fatal(err)
	}
	s.push = pm
	r := &promptRig{t, s, se, map[string]*sessWatch{}}
	r.write("names", se.ID+"\n")
	r.write("pane", composer(t))
	return r
}
func (r *promptRig) write(name, text string) { mustWrite(r.t, filepath.Join(r.se.Path, name), text) }
func (r *promptRig) sweep()                  { r.s.sweep(context.Background(), r.seen, true) }
func (r *promptRig) show(text string)        { r.write("pane", text); r.sweep() }
func (r *promptRig) probe() promptWire {
	w := httptest.NewRecorder()
	r.s.handleAttention(w, httptest.NewRequest("GET", "/api/rc/attention?id="+r.se.ID, nil))
	var got promptWire
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &got) != nil {
		r.t.Errorf("probe status %d", w.Code)
	}
	return got
}
func (r *promptRig) row() promptWire {
	body, _, err := r.s.buildSessions(context.Background(), true)
	var list struct{ Sessions []promptWire }
	if err != nil || json.Unmarshal(body, &list) != nil || len(list.Sessions) != 1 {
		r.t.Fatal("sessions", err)
	}
	return list.Sessions[0]
}
func (r *promptRig) cards() []promptWire {
	b, _ := json.Marshal(r.s.push.listNotifs(20, ""))
	var ns []promptWire
	if err := json.Unmarshal(b, &ns); err != nil {
		r.t.Fatal(err)
	}
	var cards []promptWire
	for _, n := range ns {
		if n.Kind == "approval" || n.Kind == "question" {
			cards = append(cards, n)
		}
	}
	return cards
}

func TestPromptProbeNoneThenListBuildIsNone(t *testing.T) {
	r := newPromptRig(t, "claude")
	r.sweep()
	r.show(claudeDialog)
	r.write("pane", composer(t))
	p := r.probe()
	row := r.row()
	if row.NeedsAttention || row.AttentionState != "none" || p.Obs == 0 || row.AttentionObs != p.Obs {
		t.Fatalf("probe %+v row %+v", p, row)
	}
}

func TestPromptAToBBetweenSweeps(t *testing.T) {
	for _, mode := range []string{"sweep", "probeFirst", "sameCommandTwice"} {
		t.Run(mode, func(t *testing.T) {
			r := newPromptRig(t, "claude")
			r.sweep()
			a, b := dialogWithCommand("echo A"), dialogWithCommand("echo B")
			var pushes int
			r.s.push.onNotify = func(n notification) {
				if n.Kind == "approval" {
					pushes++
				}
			}
			r.show(a)
			if mode == "sameCommandTwice" {
				r.write("pane", composer(t))
				r.probe()
				b = a
			}
			r.write("pane", b)
			if mode == "probeFirst" {
				r.probe()
			}
			r.sweep()
			r.sweep()
			ns := r.cards()
			if len(ns) != 2 || pushes != 2 || (ns[1].ResolvedObs != 0) != (mode == "sameCommandTwice") || ns[0].ResolvedObs != 0 || ns[0].PromptID == ns[1].PromptID || ns[0].PromptID != r.probe().PromptID || ns[0].AttentionID == "" {
				t.Fatalf("pushes %d cards %+v", pushes, ns)
			}
		})
	}
}

func TestPromptFastProbeDuringPush(t *testing.T) {
	r := newPromptRig(t, "claude")
	r.sweep()
	recorded := make(chan struct{})
	release := make(chan struct{})
	done := make(chan struct{})
	r.s.push.onNotify = func(n notification) {
		if n.Kind == "approval" {
			close(recorded)
			<-release
		}
	}
	go func() { defer close(done); r.show(claudeDialog) }()
	defer func() { close(release); <-done }()
	select {
	case <-recorded:
	case <-time.After(5 * time.Second):
		t.Fatal("no notification")
	}
	r.write("pane", composer(t))
	result := make(chan promptWire, 1)
	go func() { result <- r.probe() }()
	select {
	case p := <-result:
		ns := r.cards()
		if len(ns) != 1 || ns[0].ResolvedObs == 0 || ns[0].ResolvedObs != p.Obs {
			t.Fatalf("probe %+v missed card %+v", p, ns)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("delivery holds session lock")
	}
}

func TestPromptSlowSweepVsFastProbe(t *testing.T) {
	for _, first := range []string{"sweep", "probe"} {
		t.Run(first, func(t *testing.T) {
			r := newPromptRig(t, "claude")
			r.sweep()
			r.write("pane", claudeDialog)
			block := filepath.Join(r.se.Path, "block")
			mustMkdir(t, block)
			exists := func(p string) bool { _, err := os.Stat(p); return err == nil }
			done := make(chan struct{}, 2)
			read := func(sweep bool) {
				if sweep {
					r.sweep()
				} else {
					r.probe()
				}
				done <- struct{}{}
			}
			go read(first == "sweep")
			deadline := time.Now().Add(3 * time.Second)
			for !exists(filepath.Join(block, "first")) {
				if time.Now().After(deadline) {
					r.write("release", "")
					<-done
					t.Fatal("first read not started")
				}
				time.Sleep(time.Millisecond)
			}
			r.write("pane", composer(t))
			go read(first != "sweep")
			// The watcher skips a busy session. An operator read waits its turn.
			select {
			case <-done:
				if first == "sweep" {
					t.Error("probe overtook blocked sweep")
				}
				done <- struct{}{}
			case <-time.After(200 * time.Millisecond):
				if first == "probe" {
					t.Error("busy sweep did not skip")
				}
			}
			if exists(filepath.Join(r.se.Path, "second")) {
				t.Error("overlapping captures")
			}
			r.write("release", "")
			<-done
			<-done
			if got := r.row(); got.NeedsAttention != (first == "probe") {
				t.Errorf("wrong final observation: %+v", got)
			}
		})
	}
}

func TestPromptUnreadableKeepsPending(t *testing.T) {
	for _, kind := range []string{"claude", "blank", "throttled", "codex", "codexIdle", "opencode", "unparsedMenu"} {
		t.Run(kind, func(t *testing.T) {
			tool := "claude"
			if kind == "codexIdle" {
				tool = "codex"
			} else if kind == "codex" || kind == "opencode" {
				tool = kind
			}
			r := newPromptRig(t, tool)
			if kind == "codex" {
				rollout := writeRollout(t, filepath.Join(r.se.Path, ".codex"), codex164ID, codex164ID)
				mustWrite(t, rollout, mustRead(t, rollout)+`{"timestamp":"2026-07-10T10:00:01Z","type":"event_msg","payload":{"type":"task_started","turn_id":"turn-1"}}`+"\n")
			}
			r.sweep()
			pane := claudeDialog
			if tool == "codex" {
				pane = mustRead(t, obsDir+"codex.txt")
			}
			r.show(pane)
			before := r.row()
			if !before.NeedsAttention {
				t.Fatal("fixture not pending")
			}
			events := r.s.hub.subscribe()
			defer r.s.hub.unsubscribe(events)
			switch kind {
			case "blank":
				r.write("pane", " \n\t")
			case "throttled":
				r.s.tmux.until = time.Now().Add(time.Minute)
			case "unparsedMenu":
				menu := strings.ReplaceAll(mustRead(t, "testdata/claude/askq-tabbed-pane.txt"), "❯", " ")
				if _, parsed := parseAskPane(menu); !parsed || isClaudeQuestionMenu(menu) {
					t.Fatal("want parsed but undockable menu")
				}
				r.write("pane", menu)
			case "opencode":
				orig := r.s.oc.http.Transport.(fixtureTransport)
				r.s.oc.http.Transport = fixtureTransport{http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
					if strings.HasSuffix(req.URL.Path, "/form") {
						w.WriteHeader(503)
						return
					}
					orig.ServeHTTP(w, req)
				})}
			default:
				r.write("names", "")
			}
			r.sweep()
			p := r.probe()
			row := r.row()
			// The old PWA consumes only needsAttention and attention events.
			if !row.NeedsAttention || row.AttentionObs != before.AttentionObs || row.AttentionState != "unknown" || !p.Unavailable || p.Obs != 0 {
				t.Errorf("before %+v probe %+v row %+v", before, p, row)
			}
			for len(events) > 0 {
				var ev struct {
					Type    string
					Pending bool
				}
				json.Unmarshal(<-events, &ev)
				if ev.Type == "attention" && !ev.Pending {
					t.Error("false idle to old client")
				}
			}
		})
	}
}

func TestPromptDeadSessionResolves(t *testing.T) {
	for _, status := range []string{"stopped", "error", "waiting"} {
		t.Run(status, func(t *testing.T) {
			r := newPromptRig(t, "claude")
			r.sweep()
			r.show(claudeDialog)
			r.s.lists.m[r.s.cfg.profile].sessions[0].Status = status
			r.write("names", "")
			r.sweep()
			check := func(resolved bool) {
				t.Helper()
				ns := r.cards()
				if len(ns) != 1 || (ns[0].ResolvedObs != 0) != resolved || r.row().NeedsAttention == resolved {
					t.Fatalf("want resolved=%v cards %+v", resolved, ns)
				}
			}
			check(false)
			r.write("fault", "")
			r.sweep()
			check(false)
			if err := os.Remove(filepath.Join(r.se.Path, "fault")); err != nil {
				t.Fatal(err)
			}
			r.s.tmux.ok()
			r.sweep()
			check(false)
			r.sweep()
			check(status != "waiting")
		})
	}
}
func TestPromptLegacyCard(t *testing.T) {
	r := newPromptRig(t, "claude")
	r.s.push.record(pushPayload{SessionID: r.se.ID, Kind: "question"})
	r.show(claudeDialog)
	if r.cards()[0].ResolvedObs != 0 {
		t.Fatal("different kind resolved legacy card")
	}
	r.write("pane", composer(t))
	p := r.probe()
	if got := r.cards()[0].ResolvedObs; got == 0 || got != p.Obs {
		t.Fatalf("legacy verdict %d", got)
	}
}

func TestPromptQuestionSurvivesPermission(t *testing.T) {
	for _, tool := range []string{"opencode", "codex"} {
		t.Run(tool, func(t *testing.T) {
			r := newPromptRig(t, tool)
			var oc fakeOpencode
			if tool == "opencode" {
				oc.sessions = []ocSession{mkOcSession("ses_b", r.se.Path, time.Unix(100, 0))}
				r.s.oc.http.Transport = fixtureTransport{oc.handler(t)}
			}
			r.sweep()
			if tool == "opencode" {
				oc.forms = []ocForm{{ID: "form_Q", Title: "Which?", Fields: []ocFormField{{Key: "k", Type: "string"}}}}
			} else {
				path := writeRollout(t, filepath.Join(r.se.Path, ".codex"), codex164ID, codex164ID)
				mustWrite(t, path, strings.ReplaceAll(mustRead(t, fixturePath("normal.jsonl")), normalCodexID, codex164ID))
			}
			r.sweep()
			question := r.probe()
			if !question.Pending || question.Kind != "question" {
				t.Fatalf("no question: %+v", question)
			}
			oc.perms = []ocPermission{{ID: "per_B", Action: "shell"}}
			r.show(mustRead(t, obsDir+"codex.txt"))
			r.sweep()
			if p := r.probe(); p.Kind != "approval" {
				t.Fatalf("missing approval: %+v", p)
			}
			ns := r.cards()
			if len(ns) != 2 || ns[1].ResolvedObs != 0 {
				t.Fatalf("question lost %+v", ns)
			}
			oc.perms = nil
			r.show(composer(t))
			r.sweep()
			ns = r.cards()
			if len(ns) != 2 || ns[1].ResolvedObs != 0 || (ns[0].ResolvedObs != 0) != (tool == "opencode") || ns[1].PromptID != r.probe().PromptID {
				t.Fatalf("duplicate or premature resolution %+v", ns)
			}
		})
	}
}

func TestPromptRestart(t *testing.T) {
	for _, mode := range []string{"continuesRun", "AtoB", "clockStepBack"} {
		t.Run(mode, func(t *testing.T) {
			r := newPromptRig(t, "claude")
			now := time.Now()
			boot := func() {
				// Boot against the same notification store with a fresh in-memory cache.
				pm, err := newPushManager(r.se.Path, "")
				if err != nil {
					t.Fatal(err)
				}
				r.s.push = pm
				r.s.attn = newAttentionCache()
				r.seen = map[string]*sessWatch{}
				if err := r.s.initAttention(r.se.Path, now); err != nil {
					t.Fatal(err)
				}
			}
			boot()
			r.sweep()
			r.show(dialogWithCommand("echo A"))
			a := r.probe()
			if mode == "clockStepBack" {
				now = now.Add(-time.Hour)
			}
			boot()
			if mode == "AtoB" {
				r.write("pane", dialogWithCommand("echo B"))
			}
			r.sweep()
			r.sweep()
			b := r.probe()
			ns := r.cards()
			if b.Obs <= a.Obs || b.Obs > 1<<53-1 || b.PromptID == "" {
				t.Errorf("obs not increasing %+v -> %+v", a, b)
			}
			if mode == "AtoB" {
				if len(ns) != 2 || ns[1].ResolvedObs != 0 || ns[0].PromptID != b.PromptID {
					t.Errorf("lost replacement: %+v", ns)
				}
			} else if len(ns) != 1 || ns[0].ResolvedObs != 0 || b.PromptID != a.PromptID {
				t.Errorf("restarted run: %+v", ns)
			}
		})
	}
}

func TestPromptUnanchoredRedraw(t *testing.T) {
	r := newPromptRig(t, "claude")
	r.sweep()
	pane := strings.Replace(dialogWithCommand("echo task"), " Bash command", " Tool", 1)
	r.show("progress 1\n" + pane)
	a := r.probe()
	r.show("progress 2\n" + pane)
	b := r.probe()
	if a.ID == b.ID || !a.Pending || !b.Pending {
		t.Fatal("fixture must change the fallback fingerprint")
	}
	if ns := r.cards(); len(ns) != 1 || ns[0].ResolvedObs != 0 || a.PromptID == "" || a.PromptID != b.PromptID {
		t.Fatalf("redraw changed run: %+v", ns)
	}
}

func TestPromptTranscriptAskSurvivesPermission(t *testing.T) {
	r := newPromptRig(t, "claude")
	r.sweep()
	dir := filepath.Join(claudeConfigDir(), "projects", convertToClaudeDirName(r.se.Path))
	mustWrite(t, filepath.Join(dir, "cid.jsonl"), mustRead(t, "testdata/claude/askq-pending.jsonl"))
	menu := mustRead(t, "testdata/claude/askq-tabbed-pane.txt")
	r.show(menu)
	r.show(claudeDialog)
	r.sweep()
	r.show(menu)
	ns := r.cards()
	if len(ns) != 2 || ns[1].Kind != "question" || ns[1].ResolvedObs != 0 || ns[0].ResolvedObs != 0 {
		t.Fatalf("lost or repaged ask %+v", ns)
	}
}

func TestPromptLockTimeout(t *testing.T) {
	r := newPromptRig(t, "claude")
	r.sweep()
	r.show(claudeDialog)
	a := r.s.attn.session(r.se.ID)
	a.tryLock()
	defer a.unlock()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	got := r.s.probeAttention(ctx, r.se)
	if !got.Unavailable || got.Obs != 0 || !r.row().NeedsAttention || r.cards()[0].ResolvedObs != 0 {
		t.Fatal("timeout retired a prompt")
	}
}

func TestPromptBlockRollover(t *testing.T) {
	r := newPromptRig(t, "claude")
	now := time.Now()
	if err := r.s.initAttention(r.se.Path, now); err != nil {
		t.Fatal(err)
	}
	r.s.attn.obs |= (1 << obsBits) - 1
	last := r.s.attn.obs
	after := r.probe()
	if mustRead(t, r.s.attn.path) != strconv.FormatInt(after.Obs>>obsBits, 10) {
		t.Fatal("rollover not reserved")
	}
	r.s.attn = newAttentionCache()
	if err := r.s.initAttention(r.se.Path, now.Add(-time.Hour)); err != nil {
		t.Fatal(err)
	}
	restart := r.probe()
	if after.Obs != last+1 || restart.Obs <= after.Obs {
		t.Fatalf("obs %d -> %d -> %d", last, after.Obs, restart.Obs)
	}
}

func TestPromptEventResolvesOnce(t *testing.T) {
	r := newPromptRig(t, "claude")
	r.sweep()
	r.show(claudeDialog)
	ns := r.cards()
	if len(ns) != 1 {
		t.Fatalf("want one card, got %d", len(ns))
	}
	events := r.s.hub.subscribe()
	defer r.s.hub.unsubscribe(events)
	r.write("pane", composer(t))
	p := r.probe()
	r.probe()
	r.sweep()
	var ev struct {
		Type     string
		Obs      int64
		Resolved []string
	}
	if len(events) != 1 || json.Unmarshal(<-events, &ev) != nil || ev.Type != "attention" || ev.Obs != p.Obs || len(ev.Resolved) != 1 || ev.Resolved[0] != ns[0].ID {
		t.Fatalf("verdict event %+v", ev)
	}
	pm, err := newPushManager(r.se.Path, "")
	if err != nil {
		t.Fatal(err)
	}
	r.show(claudeDialog)
	if pm.notifs[0].ResolvedObs != p.Obs {
		t.Fatal("verdict not final on disk")
	}
}

// Nobody answers: the same dialog is only drawn again, with another cursor,
// width or half-entered answer. No redraw may retire the first card.
func TestPromptRedrawKeepsRun(t *testing.T) {
	menu := func(name string) string { return mustRead(t, "testdata/claude/"+name+".txt") }
	swap := func(s string, pairs ...string) string {
		for i := 0; i < len(pairs); i += 2 {
			if !strings.Contains(s, pairs[i]) {
				t.Fatalf("fixture lacks %q", pairs[i])
			}
			s = strings.Replace(s, pairs[i], pairs[i+1], 1)
		}
		return s
	}
	bash := dialogWithCommand("echo one two three four")
	edit := strings.Repeat("─", 120) + "\n Edit file\n x.go\n Do you want to make this edit to x.go?\n ❯ 1. Yes\n   2. No\n\n Esc to cancel · Tab to amend\n"
	codex := mustRead(t, obsDir+"codex.txt")
	single := menu("askq-single-pane")
	for _, c := range []struct{ name, tool, before, after string }{
		{"approvalCursor", "claude", bash, swap(bash, " ❯ 1.", "   1.", "   2.", " ❯ 2.")},
		{"approvalCursorAndFooter", "claude", bash, swap(bash, " ❯ 1.", "   1.", "   2.", " ❯ 2.", " · Tab to amend", "")},
		{"approvalAmending", "claude", bash, swap(bash, "1. Yes", "1. Yes, and run 1. the tests")},
		{"approvalRewrapped", "claude", bash, swap(bash, "two three", "two\n   three")},
		{"approvalRuleWidth", "claude", edit, swap(edit, strings.Repeat("─", 120), strings.Repeat("─", 60))},
		{"codexCursor", "codex", codex, swap(codex, "› 1.", "  1.", "  2.", "› 2.")},
		{"codexRewrapped", "codex", codex, swap(codex, "deploy staging", "deploy\n    staging")},
		{"questionTyping", "claude", single, swap(single, "❯ 1. One", "  1. One", "  4. Type something.", "❯ 4. 5. my own words")},
		{"questionRewrapped", "claude", single, swap(single, "Pick one?", "Pick\none?", "First option", "First\n     option")},
		{"questionToggled", "claude", menu("askq-multi-empty"), menu("askq-multi-toggled")},
		{"questionNextPage", "claude", menu("askq-multi-toggled"), menu("askq-multi-right")},
		{"questionReview", "claude", menu("askq-multi-toggled"), menu("askq-multi-review")},
	} {
		for _, mode := range []string{"sweep", "probeFirst", "pushesOff", "restart"} {
			t.Run(c.name+"/"+mode, func(t *testing.T) {
				r := newPromptRig(t, c.tool)
				r.sweep()
				pushes := 0
				r.s.push.onNotify = func(n notification) {
					if n.Kind == "approval" || n.Kind == "question" {
						pushes++
					}
				}
				r.show(c.before)
				a := r.probe()
				if !a.Pending || len(r.cards()) != 1 {
					t.Fatalf("fixture not pending: %+v", a)
				}
				r.write("pane", c.after)
				switch mode {
				case "probeFirst": // the phone refreshes before the next sweep
					r.probe()
					if ns := r.cards(); len(ns) != 1 || ns[0].ResolvedObs != 0 {
						t.Errorf("refresh resolved a pending prompt: %+v", ns)
					}
				case "pushesOff": // then no second card would ever replace the first
					r.s.push.prefs.Approve = false
					r.sweep()
					r.s.push.prefs.Approve = true
				case "restart":
					r.s.attn = newAttentionCache()
					if err := r.s.initAttention(r.se.Path, time.Now()); err != nil {
						t.Fatal(err)
					}
				}
				r.sweep()
				r.sweep()
				r.sweep()
				b := r.probe()
				ns := r.cards()
				same := c.name == "approvalCursor" || c.name == "approvalRuleWidth" || c.name == "codexCursor"
				if !b.Pending || len(ns) < 1 || len(ns) > 2 || ns[len(ns)-1].ResolvedObs != 0 || ns[0].ResolvedObs != 0 || pushes != len(ns) || a.PromptID == "" || same && (b.PromptID != a.PromptID || len(ns) != 1) {
					t.Errorf("redraw ended the run: %d pushes, %+v -> %+v, cards %+v", pushes, a, b, ns)
				}
				if c.tool == "codex" {
					return
				} // no captured Codex composer yet
				r.show(composer(t))
				if ns := r.cards(); ns[len(ns)-1].ResolvedObs == 0 {
					t.Error("answered prompt stayed pending")
				}
			})
		}
	}
}

// The transcript names the question. Losing or finding it mid-prompt is not
// an answer, but another tool_use ID is another question, whatever it looks like.
func TestPromptAskTranscriptComesAndGoes(t *testing.T) {
	r := newPromptRig(t, "claude")
	r.sweep()
	path := filepath.Join(claudeConfigDir(), "projects", convertToClaudeDirName(r.se.Path), "cid.jsonl")
	idle, ask := mustRead(t, path), mustRead(t, "testdata/claude/askq-pending.jsonl")
	menu := mustRead(t, "testdata/claude/askq-tabbed-pane.txt")
	r.show(menu)
	fallback := r.probe()
	mustWrite(t, path, ask)
	r.sweep()
	exact := r.probe()
	mustWrite(t, path, idle)
	r.sweep()
	ns := r.cards()
	if fallback.ID == exact.ID || !strings.HasPrefix(exact.ID, "claude-askq-") {
		t.Fatalf("fixture must change the ID: %q %q", fallback.ID, exact.ID)
	}
	if len(ns) != 1 || ns[0].ResolvedObs != 0 || r.probe().PromptID != fallback.PromptID {
		t.Fatalf("transcript change ended the run: %+v", ns)
	}
	mustWrite(t, path, ask)
	r.sweep()
	mustWrite(t, path, strings.ReplaceAll(ask, strings.TrimPrefix(exact.ID, "claude-askq-"), "toolu_another"))
	r.sweep()
	if ns = r.cards(); len(ns) != 2 || ns[0].ResolvedObs != 0 || ns[1].ResolvedObs != 0 {
		t.Fatalf("second question shares the first card: %+v", ns)
	}
}

func TestPromptCorruptBlockStillBoots(t *testing.T) {
	for name, body := range map[string]string{
		"empty": "", "zeroed": "\x00\x00\x00\x00", "partial": "17654x", "outOfRange": "99999999999", "negative": "-5",
	} {
		t.Run(name, func(t *testing.T) {
			r := newPromptRig(t, "claude")
			now := time.Now()
			if err := r.s.initAttention(r.se.Path, now); err != nil {
				t.Fatal(err)
			}
			r.sweep()
			r.show(claudeDialog)
			before := r.probe()
			block := filepath.Join(r.se.Path, "deck-remote-attention-block")
			mustWrite(t, block, body)
			r.s.attn = newAttentionCache()
			// The clock also stepped back, so only the cards still know the old counter.
			if err := r.s.initAttention(r.se.Path, now.Add(-time.Hour)); err != nil {
				t.Fatalf("server does not boot: %v", err)
			}
			if row := r.row(); !row.NeedsAttention || row.AttentionState != "unknown" || r.cards()[0].ResolvedObs != 0 {
				t.Errorf("prompt lost at boot: %+v", row)
			}
			after := r.probe()
			if after.Obs <= before.Obs || after.PromptID != before.PromptID {
				t.Errorf("%+v -> %+v", before, after)
			}
			r.show(composer(t))
			if r.cards()[0].ResolvedObs == 0 {
				t.Error("answered prompt stayed pending")
			}
			r.s.attn = newAttentionCache()
			if err := r.s.initAttention(r.se.Path, now); err != nil || mustRead(t, block) == body {
				t.Errorf("block not repaired: %v", err)
			}
		})
	}
}

func TestPromptUnsupportedHarnessIsUnknown(t *testing.T) {
	for _, tool := range []string{"shell", "gemini"} {
		t.Run(tool, func(t *testing.T) {
			r := newPromptRig(t, "claude")
			r.s.lists.m[r.s.cfg.profile].sessions[0].Tool = tool
			r.s.push.record(pushPayload{SessionID: r.se.ID, Kind: "approval"})
			p := r.probe()
			if !p.Unavailable || p.Pending || p.Obs != 0 || r.cards()[0].ResolvedObs != 0 || r.row().AttentionState != "unknown" {
				t.Fatalf("unread pane answered: %+v %+v", p, r.cards())
			}
		})
	}
}
