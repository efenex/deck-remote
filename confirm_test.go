package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func confirmRig(t *testing.T, tool string) (*promptRig, *int) {
	r := newPromptRig(t, tool)
	if tool == "opencode" {
		idle := &fakeOpencode{sessions: []ocSession{mkOcSession("ses_b", r.se.Path, time.Unix(100, 0))}}
		r.s.oc.http.Transport = fixtureTransport{idle.handler(t)}
	}
	r.sweep()
	var mu sync.Mutex
	pushes := 0
	r.s.push.onNotify = func(n notification) {
		if n.Kind == "approval" || n.Kind == "question" {
			mu.Lock()
			pushes++
			mu.Unlock()
		}
	}
	return r, &pushes
}
func TestConfirmRedraw(t *testing.T) {
	cap := mustRead(t, "testdata/claude/permission-with-subagents.txt")
	bash := dialogWithCommand("echo task")
	q := mustRead(t, "testdata/claude/askq-tabbed-pane.txt")
	codex := mustRead(t, obsDir+"codex.txt")
	for _, c := range []struct{ name, tool, a, b string }{
		{"realDashWidth", "claude", cap, strings.ReplaceAll(cap, "╌╌", "╌")},
		{"backgroundCursor", "claude", mustRead(t, "testdata/claude/permission-with-background-task.txt"), strings.NewReplacer("❯ 1.", "  1.", "  2. Yes", "❯ 2. Yes").Replace(mustRead(t, "testdata/claude/permission-with-background-task.txt"))},
		{"realCursor", "claude", cap, strings.NewReplacer("❯ 1.", "  1.", "  2. No", "❯ 2. No").Replace(cap)},
		{"wrappedAmend", "claude", bash, strings.Replace(bash, "1. Yes", "1. Yes, and run\n      1. the tests", 1)},
		{"wrappedQuestionFooter", "claude", q, strings.Replace(q, "· Esc to cancel", "·\nEsc to cancel", 1)},
		{"wrappedCmdQuestion", "claude", bash, strings.Replace(bash, "want to proceed", "want to\n proceed", 1)},
		{"codexCursor", "codex", codex, strings.NewReplacer("› 1.", "  1.", "  2.", "› 2.").Replace(codex)},
	} {
		t.Run(c.name, func(t *testing.T) {
			if c.a == c.b {
				t.Fatal("bad fixture")
			}
			r, n := confirmRig(t, c.tool)
			r.show(c.a)
			a := r.probe()
			if !a.Pending || len(r.cards()) != 1 {
				t.Fatal("initial state")
			}
			r.write("pane", c.b)
			b := r.probe()
			cards := r.cards()
			t.Logf("probe: pending=%v unknown=%v sameRun=%v oldResolved=%d", b.Pending, b.Unavailable, b.PromptID == a.PromptID, cards[0].ResolvedObs)
			r.s.push.prefs.Approve = false
			r.sweep()
			r.s.push.prefs.Approve = true
			r.sweep()
			cards = r.cards()
			open := 0
			for _, x := range cards {
				if x.ResolvedObs == 0 {
					open++
				}
			}
			t.Logf("after sweeps: open=%d total=%d pushes=%d", open, len(cards), *n)
			if c.name == "wrappedQuestionFooter" || c.name == "wrappedCmdQuestion" {
				if !b.Unavailable {
					t.Error("not unknown")
				}
			} else if c.name != "wrappedAmend" && a.PromptID != b.PromptID {
				t.Error("cursor/rule changed occurrence")
			}
			limit := 1
			if c.name == "wrappedAmend" {
				limit = 2
			}
			if cards[len(cards)-1].ResolvedObs != 0 || open != len(cards) || open > limit || *n != open {
				t.Error("live card lost")
			}
		})
	}
}
func TestConfirmOverlay(t *testing.T) {
	for _, mode := range []string{"exactThrough", "missBefore", "missDuring", "missAfter"} {
		t.Run(mode, func(t *testing.T) {
			r, n := confirmRig(t, "claude")
			path := filepath.Join(claudeConfigDir(), "projects", convertToClaudeDirName(r.se.Path), "cid.jsonl")
			idle, ask := mustRead(t, path), mustRead(t, "testdata/claude/askq-pending.jsonl")
			q := mustRead(t, "testdata/claude/askq-tabbed-pane.txt")
			mustWrite(t, path, ask)
			r.show(q)
			a := r.probe()
			if !strings.HasPrefix(a.ID, "claude-askq-") {
				t.Fatal("expected exact")
			}
			if mode == "missBefore" {
				mustWrite(t, path, idle)
				b := r.probe()
				if b.ID == a.ID || b.PromptID != a.PromptID {
					t.Fatal("expected fallback")
				}
				mustWrite(t, path, ask)
			}
			if mode == "missDuring" {
				mustWrite(t, path, idle)
			}
			r.show(claudeDialog)
			r.sweep()
			if cards := r.cards(); len(cards) != 2 || cards[1].ResolvedObs != 0 {
				t.Error("overlay retired question")
			}
			if mode == "missAfter" {
				mustWrite(t, path, idle)
			} else {
				mustWrite(t, path, ask)
			}
			r.show(q)
			mustWrite(t, path, ask)
			r.sweep()
			b := r.probe()
			cards := r.cards()
			t.Logf("returned sameExact=%v sameRun=%v cards=%d pushes=%d", a.ID == b.ID, a.PromptID == b.PromptID, len(cards), *n)
			if a.PromptID != b.PromptID || cards[len(cards)-1].ResolvedObs != 0 || cards[0].ResolvedObs != 0 || len(cards) != 2 || *n != 2 {
				t.Error("original question lost")
			}
		})
	}
}
func TestConfirmSuccessor(t *testing.T) {
	q := mustRead(t, "testdata/claude/askq-tabbed-pane.txt")
	cmd := dialogWithCommand("echo A")
	for _, c := range []struct {
		name, a, b string
		idle       bool
	}{
		{"different", cmd, dialogWithCommand("echo B"), false},
		{"identicalWithIdle", cmd, cmd, true},
		{"identicalNoIdle", cmd, cmd, false},
		{"literalSpace", dialogWithCommand("echo 'a b'"), dialogWithCommand("echo 'ab'"), false},
		{"changedTabs", q, strings.Replace(q, "Other gates", "Next steps", 1), false},
		{"sameTabsNewQuestion", q, strings.Replace(q, "The per-leaf output scan", "A new scan", 1), false},
	} {
		t.Run(c.name, func(t *testing.T) {
			r, n := confirmRig(t, "claude")
			r.show(c.a)
			a, _ := r.s.attn.get(r.se.ID)
			if !a.Pending || len(r.cards()) != 1 {
				t.Fatal("initial state")
			}
			if c.idle {
				r.write("pane", composer(t))
				p := r.probe()
				if p.Pending || p.Unavailable || r.cards()[0].ResolvedObs == 0 {
					t.Fatal("answer not resolved on refresh")
				}
			}
			r.write("pane", c.b)
			r.probe()
			r.sweep()
			r.sweep()
			b := r.probe()
			cards := r.cards()
			if c.name == "identicalNoIdle" {
				if *n != 1 || len(cards) != 1 || cards[0].ResolvedObs != 0 || b.PromptID != a.PromptID {
					t.Error("indistinguishable prompts")
				}
				return
			}
			if len(cards) != 2 || cards[0].ResolvedObs != 0 || (cards[1].ResolvedObs != 0) != c.idle || *n != 2 || cards[0].PromptID != b.PromptID {
				t.Error("no fresh card")
			}
		})
	}
}
func TestConfirmSessions(t *testing.T) {
	r, n := confirmRig(t, "claude")
	other := r.se
	other.ID = "otherID"
	other.TmuxSession = "otherTmux"
	list := r.s.lists.m[r.s.cfg.profile]
	list.sessions = append(list.sessions, other)
	r.s.lists.m[r.s.cfg.profile] = list
	r.write("names", r.se.ID+"\notherTmux\n")
	r.sweep()
	r.show(claudeDialog)
	a := r.probe()
	b := r.s.probeAttention(context.Background(), other)
	r.write("pane", composer(t))
	r.probe()
	cards := r.cards()
	t.Logf("sameID=%v sameRun=%v cards=%d baselinePushes=%d", a.ID == b.ID, a.PromptID == b.PromptID, len(cards), *n)
	if !b.Pending || a.PromptID == b.PromptID || a.ID != b.ID || len(cards) != 2 || *n != 2 {
		t.Fatal("unexpected notifications")
	}
	for _, card := range cards {
		if (card.PromptID == a.PromptID) != (card.ResolvedObs > 0) {
			t.Fatal("wrong card closed")
		}
	}
	if a.PromptID == b.PromptID {
		t.Fatal("session collision")
	}
	if x, _ := r.s.attn.get(other.ID); !x.Pending {
		t.Fatal("peer resolved")
	}
}
func TestConfirmHidden(t *testing.T) {
	for _, mode := range []string{"baseline", "muted", "control"} {
		t.Run(mode, func(t *testing.T) {
			r := newPromptRig(t, "claude")
			n := 0
			r.s.push.onNotify = func(x notification) {
				if x.Kind == "approval" {
					n++
				}
			}
			if mode != "baseline" {
				r.sweep()
				r.s.push.prefs.Approve = false
			}
			r.show(dialogWithCommand("echo 'a b'"))
			a := r.probe()
			r.s.push.prefs.Approve = true
			base := 0
			if mode == "baseline" {
				base = 1
			}
			if len(r.cards()) != base || !a.Pending || n != 0 {
				t.Error("baseline must be silent but visible")
			}
			bCmd := "echo 'ab'"
			if mode == "control" {
				bCmd = "echo 'c'"
			}
			r.show(dialogWithCommand(bCmd))
			r.sweep()
			b := r.probe()
			t.Logf("pending=%v differentID=%v sameRun=%v cards=%d pushes=%d", b.Pending, b.ID != a.ID, b.PromptID == a.PromptID, len(r.cards()), n)
			if n != 1 || len(r.cards()) != base+1 || b.PromptID == a.PromptID || r.cards()[0].PromptID != b.PromptID {
				t.Error("B invisible")
			}
		})
	}
}
func TestConfirmLearnedExact(t *testing.T) {
	for _, restart := range []bool{false, true} {
		name := "noRestart"
		if restart {
			name = "restart"
		}
		t.Run(name, func(t *testing.T) {
			r, n := confirmRig(t, "claude")
			path := filepath.Join(claudeConfigDir(), "projects", convertToClaudeDirName(r.se.Path), "cid.jsonl")
			ask := mustRead(t, "testdata/claude/askq-pending.jsonl")
			q := mustRead(t, "testdata/claude/askq-tabbed-pane.txt")
			r.show(q)
			f := r.probe()
			mustWrite(t, path, ask)
			a := r.probe()
			if !strings.HasPrefix(a.ID, "claude-askq-") || a.PromptID != f.PromptID || f.ID == a.ID {
				t.Fatal("initial state")
			}
			if restart {
				pm, err := newPushManager(r.se.Path, "")
				if err != nil {
					t.Fatal(err)
				}
				pm.onNotify = r.s.push.onNotify
				r.s.push = pm
				r.s.attn = newAttentionCache()
				if err := r.s.initAttention(r.se.Path, time.Now()); err != nil {
					t.Fatal(err)
				}
			}
			mustWrite(t, path, strings.ReplaceAll(ask, strings.TrimPrefix(a.ID, "claude-askq-"), "toolu_another"))
			r.sweep()
			b := r.probe()
			if !strings.HasPrefix(b.ID, "claude-askq-") || b.ID == a.ID {
				t.Fatal("expected distinct tool use IDs")
			}
			t.Logf("distinct exact IDs, sameRun=%v cards=%d pushes=%d", a.PromptID == b.PromptID, len(r.cards()), *n)
			if *n != 2 || len(r.cards()) != 2 {
				t.Error("no fresh card for B")
			}
		})
	}
}
func isolatedPromptTmux(t *testing.T) (*promptRig, *int, func(string, ...string) string, string) {
	t.Helper()
	r, n := confirmRig(t, "claude")
	if _, err := exec.LookPath("tmux"); err != nil {
		t.Skip("requires tmux")
	}
	tmp, err := os.MkdirTemp(filepath.Clean(os.TempDir()), "p")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(tmp) })
	t.Setenv("TMUX_TMPDIR", tmp)
	t.Setenv("TMUX", "")
	t.Setenv("LC_ALL", "C.UTF-8")
	r.se.TmuxSocket = "r2"
	r.s.cfg.tmuxBin = "tmux"
	r.s.lists.m[r.s.cfg.profile].sessions[0] = r.se
	tm := func(in string, args ...string) string {
		cmd := exec.Command("tmux", append([]string{"-L", "r2", "-f", "/dev/null"}, args...)...)
		cmd.Stdin = strings.NewReader(strings.ReplaceAll(in, "\n", "\r\n"))
		out, e := cmd.CombinedOutput()
		if e != nil {
			t.Fatalf("tmux %s: %v %s", args[0], e, out)
		}
		return strings.TrimSpace(string(out))
	}
	base := tm("", "new-session", "-d", "-P", "-F", "#{pane_id}", "-s", r.se.TmuxSession, "-x", "160", "-y", "100", "/usr/bin/sleep", "15")
	t.Cleanup(func() { tm("", "kill-session", "-t", r.se.TmuxSession) })
	return r, n, tm, base
}

func TestPromptTmuxCLocale(t *testing.T) {
	for _, status := range []string{"waiting", "error"} {
		t.Run(status, func(t *testing.T) {
			r, pushes, tm, base := isolatedPromptTmux(t)
			tm(dialogWithCommand("echo test"), "split-window", "-I", "-t", base)
			r.sweep()
			before := r.probe()
			if !before.Pending || len(r.cards()) != 1 {
				t.Fatal("expected live approval")
			}

			// Simulate a daemon restart outside tmux. Even an empty TMUX
			// variable would make tmux assume the client supports UTF-8.
			t.Setenv("LC_ALL", "C")
			if err := os.Unsetenv("TMUX"); err != nil {
				t.Fatal(err)
			}
			r.s.lists.m[r.s.cfg.profile].sessions[0].Status = status
			r.s.attn = newAttentionCache()
			if err := r.s.initAttention(r.se.Path, time.Now()); err != nil {
				t.Fatal(err)
			}
			for range 3 {
				r.sweep()
			}
			after := r.probe()
			open, total := cardCounts(r)
			if !after.Pending || after.Unavailable || after.PromptID != before.PromptID || open != 1 || total != 1 || *pushes != 1 {
				t.Fatalf("C locale: pending=%v unavailable=%v open=%d/%d pushes=%d", after.Pending, after.Unavailable, open, total, *pushes)
			}
		})
	}
}

func TestConfirmSplit(t *testing.T) {
	r, n, tm, base := isolatedPromptTmux(t)
	aText := dialogWithCommand("echo test")
	bText := strings.NewReplacer("❯ 1.", "  1.", "  2. No", "❯ 2. No").Replace(aText)
	first := tm(aText, "split-window", "-I", "-d", "-P", "-F", "#{pane_id}", "-t", base)
	second := tm(bText, "split-window", "-I", "-d", "-P", "-F", "#{pane_id}", "-t", base)
	if first == second {
		t.Fatal("no split")
	}
	tm("", "select-pane", "-t", first)
	r.sweep()
	a := r.probe()
	tm("", "select-pane", "-t", second)
	r.sweep()
	b := r.probe()
	if !a.Pending || !b.Pending || a.ID == b.ID {
		t.Fatalf("expected two different live captures; pending=%v/%v sameID=%v", a.Pending, b.Pending, a.ID == b.ID)
	}
	t.Logf("panes %s and %s both live, sameRun=%v cards=%d pushes=%d", first, second, a.PromptID == b.PromptID, len(r.cards()), *n)
	if a.PromptID == b.PromptID || len(r.cards()) != 2 || *n != 2 {
		t.Error("split prompts merged")
	}
	tm(composer(t), "split-window", "-I", "-t", base)
	if p := r.probe(); p.Unavailable || p.Pending {
		t.Fatal("expected composer in third split")
	}
	if r.cards()[0].ResolvedObs != 0 {
		t.Error("idle sibling cleared a prompt")
	}

}
func TestConfirmCounter(t *testing.T) {
	for _, v := range []string{"junk", "8589934590"} {
		t.Run(v, func(t *testing.T) {
			r := newPromptRig(t, "claude")
			r.write("deck-remote-attention-block", v)
			boot := func() {
				r.s.attn = newAttentionCache()
				if err := r.s.initAttention(r.se.Path, time.Now()); err != nil {
					t.Fatal(err)
				}
			}
			boot()
			r.sweep()
			r.show(claudeDialog)
			a := r.cards()[0]
			boot()
			r.write("pane", composer(t))
			b := r.probe()
			t.Logf("old obs=%d idle obs=%d resolved=%d", a.Obs, b.Obs, r.cards()[0].ResolvedObs)
			if r.cards()[0].ResolvedObs == 0 {
				t.Error("answered card stuck")
			}
		})
	}
}
func TestConfirmUnknown(t *testing.T) {
	for _, tool := range []string{"shell", "gemini", "pi", "omp"} {
		t.Run(tool, func(t *testing.T) {
			r := newPromptRig(t, "claude")
			r.s.lists.m[r.s.cfg.profile].sessions[0].Tool = tool
			r.s.push.record(pushPayload{SessionID: r.se.ID, Kind: "approval"})
			r.write("pane", "")
			p := r.probe()
			t.Logf("unknown=%v resolved=%d", p.Unavailable, r.cards()[0].ResolvedObs)
			if r.cards()[0].ResolvedObs != 0 {
				t.Error("external card closed")
			}
			if tool == "pi" || tool == "omp" {
				r.write("pane", readFixture(t, "pane-idle.txt"))
				r.probe()
				if r.cards()[0].ResolvedObs == 0 {
					t.Error("editor did not close")
				}
			}
		})
	}
}
func cardCounts(r *promptRig) (open, total int) {
	for _, n := range r.cards() {
		total++
		if n.ResolvedObs == 0 {
			open++
		}
	}
	return
}

func TestConfirmOpencodeUnreadable(t *testing.T) {
	for _, mode := range []string{"service.json gone", "refused", "session", "message", "permission", "form", "malformed", "lost session"} {
		t.Run(mode, func(t *testing.T) {
			r := newPromptRig(t, "opencode")
			r.sweep()
			r.sweep()
			r.s.push.record(pushPayload{SessionID: r.se.ID, Kind: "approval"})
			before := r.row()
			if !before.NeedsAttention {
				t.Fatal("fixture not pending")
			}
			orig := r.s.oc.http.Transport.(fixtureTransport)
			fail := func(code int, body string, match func(string) bool) {
				r.s.oc.http.Transport = fixtureTransport{http.HandlerFunc(func(w http.ResponseWriter, q *http.Request) {
					if match(q.URL.Path) {
						w.WriteHeader(code)
						w.Write([]byte(body))
						return
					}
					orig.ServeHTTP(w, q)
				})}
			}
			switch mode {
			case "service.json gone":
				os.Remove(filepath.Join(r.se.Path, "service.json"))
			case "refused":
				r.s.oc.http.Transport = nil
				mustWrite(t, filepath.Join(r.se.Path, "service.json"), "{\"url\":\"http://127.0.0.1:1\",\"password\":\"pw\",\"pid\":1}")
			case "malformed":
				fail(200, "<html>", func(p string) bool { return strings.HasSuffix(p, "/permission") })
			case "session":
				fail(503, "", func(p string) bool { return p == "/api/session" })
			case "lost session":
				fail(200, "{\"data\":[]}", func(p string) bool { return p == "/api/session" })
			default:
				fail(503, "", func(p string) bool { return strings.HasSuffix(p, "/"+mode) })
			}
			r.sweep()
			p := r.probe()
			row := r.row()
			o, n := cardCounts(r)
			t.Logf("probe pending=%v unavailable=%v; row needs=%v state=%s; open=%d/%d", p.Pending, p.Unavailable, row.NeedsAttention, row.AttentionState, o, n)
			if o != n || !row.NeedsAttention {
				t.Error("unreadable service resolved a prompt")
			}
		})
	}
}

// A dialog that cannot be anchored and changes on every read: does each read publish?
func TestConfirmProbeEventStorm(t *testing.T) {
	r := newPromptRig(t, "claude")
	r.sweep()
	pane := strings.Replace(dialogWithCommand("echo task"), " Bash command", " Tool", 1)
	r.show("progress 0\n" + pane)
	ch := r.s.hub.subscribe()
	defer r.s.hub.unsubscribe(ch)
	for i := 1; i <= 5; i++ {
		r.write("pane", "progress "+strings.Repeat("x", i)+"\n"+pane)
		r.probe()
	}
	t.Logf("5 probes published %d events", len(ch))
	if len(ch) > 0 {
		t.Error("a read-only probe publishes an event that makes every open sheet probe again")
	}
}

func TestConfirmPermissionEndpoint(t *testing.T) {
	r := newPromptRig(t, "claude")
	r.write("pane", "  \n")
	w := httptest.NewRecorder()
	r.s.handlePermission(w, httptest.NewRequest("GET", "/api/rc/permission?id="+r.se.ID, nil))
	t.Logf("blank pane: %s", w.Body.String())
	if !strings.Contains(w.Body.String(), "unavailable") {
		t.Error("blank pane reported as not pending")
	}
}
