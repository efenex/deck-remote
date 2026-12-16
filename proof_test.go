package main

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestPromptPartialLayouts(t *testing.T) {
	paths, _ := filepath.Glob("testdata/claude/*.txt")
	count := 0
	for _, path := range paths {
		if strings.HasSuffix(path, "submitted.txt") {
			continue
		}
		count++
		t.Run(filepath.Base(path), func(t *testing.T) {
			pane := mustRead(t, path)
			rows := strings.Split(pane, "\n")
			check := func(s string, i int) {
				info, _ := claudeAdapter{}.Attention(context.Background(), sessionInfo{}, s, true)
				if !info.Pending && !info.Unavailable {
					t.Fatalf("parser miss became idle at row %d", i)
				}
			}
			for i := range rows {
				check(strings.Join(rows[:i+1], "\n"), i)
				if strings.Contains(rows[i], "?") || strings.Contains(rows[i], "Esc to cancel") {
					wrap := strings.Replace(rows[i], " ", "\n", -1)
					check(strings.Replace(pane, rows[i], wrap, 1), i)
				}
			}
		})
	}
	if count != 20 {
		t.Fatalf("review prompt corpus: %d screens", count)
	}
	for name, s := range map[string]string{"staleComposer": composer(t) + "\n Do you want to\n proceed?\n ❯ 1. Yes", "numberedDraft": "──────────\n❯ 1. text\n──────────", "staleTabs": composer(t) + "\n ← ☐ Test ✔ Submit →", "partial": "───────\n❯"} {
		t.Run(name, func(t *testing.T) {
			info, _ := claudeAdapter{}.Attention(context.Background(), sessionInfo{}, s, true)
			if !info.Unavailable {
				t.Error("not unknown")
			}
		})
	}
	rows := strings.Split(mustRead(t, obsDir+"codex.txt"), "\n")
	for i := range rows {
		info := codexAttention(harnessSnapshot{}, strings.Join(rows[:i+1], "\n"), true)
		if !info.Pending && !info.Unavailable {
			t.Fatal("partial Codex prompt classified idle")
		}
	}
}

func TestPromptPositiveIdle(t *testing.T) {
	for _, s := range []string{composer(t), mustRead(t, "testdata/claude/askq-multi-walker-submitted.txt"), "✻ Working (esc to interrupt)\n────────\n❯ draft\n────────\n shortcuts"} {
		r, _ := confirmRig(t, "claude")
		r.show(claudeDialog)
		r.write("pane", s)
		p := r.probe()
		if p.Pending || p.Unavailable || r.cards()[0].ResolvedObs == 0 || r.row().NeedsAttention {
			t.Error("composer failed to clear")
		}
	}
}

func TestPromptSuppression(t *testing.T) {
	for _, mode := range []string{"quiet", "unsubscribed", "disabled"} {
		for _, change := range []string{"same", "rewrap", "rule", "amend", "dash"} {
			t.Run(mode+"/"+change, func(t *testing.T) {
				r, n := confirmRig(t, "claude")
				a := dialogWithCommand("echo one two")
				b := a
				switch change {
				case "rule":
					a = strings.Repeat("─", 120) + "\n Edit file\n x.go\n Do you want to make this edit to x.go?\n ❯ 1. Yes\n   2. No\n Esc to cancel · Tab to amend\n"
					b = strings.ReplaceAll(a, "──", "─")
				case "rewrap":
					b = strings.Replace(a, "one two", "one\n   two", 1)
				case "amend":
					b = strings.Replace(a, "1. Yes", "1. Yes, and run\n      1. the tests", 1)
				case "dash":
					a = mustRead(t, "testdata/claude/permission-with-subagents.txt")
					b = strings.ReplaceAll(a, "╌╌", "╌")
				}
				if change != "same" {
					r.show(a)
				}
				prefs := r.s.push.prefs
				switch mode {
				case "quiet":
					r.s.push.prefs.QuietOn = true
					r.s.push.prefs.QuietStart = 0
					r.s.push.prefs.QuietEnd = 1440
				case "disabled":
					r.s.push.prefs.Approve = false
				}
				r.write("pane", b)
				r.s.sweep(context.Background(), r.seen, mode != "unsubscribed")
				if change == "same" && len(r.cards()) != 0 {
					t.Fatal("muted card")
				}
				r.s.push.prefs = prefs
				r.sweep()
				r.sweep()
				r.sweep()
				o, total := cardCounts(r)
				want := 1
				if change == "rewrap" {
					want = 2
				}
				if o != want || total != want || *n != want {
					t.Errorf("want %d open, got %d/%d pushes %d", want, o, total, *n)
				}
			})
		}
	}
}

func TestPromptAmendmentPauses(t *testing.T) {
	r, pushes := confirmRig(t, "claude")
	original := dialogWithCommand("echo one two three")
	r.show(original)
	first := r.probe()
	for _, amendment := range []string{"run", "run the", "run the tests", "run the tests too"} {
		r.show(strings.Replace(original, "1. Yes", "1. Yes, and "+amendment, 1))
		r.sweep()
		r.sweep()
		p := r.probe()
		if !p.Pending || p.ID == first.ID || p.PromptID != first.PromptID {
			t.Error("an amendment should change the guard but not the occurrence")
		}
	}
	if open, total := cardCounts(r); open != 1 || total != 1 || *pushes != 1 {
		t.Fatalf("after four pauses: open=%d/%d pushes=%d", open, total, *pushes)
	}
}

func TestPromptSettled(t *testing.T) {
	for _, mode := range []string{"countdown", "unanchored", "lostKey"} {
		t.Run(mode, func(t *testing.T) {
			r, n := confirmRig(t, "claude")
			r.show(countdownDialog("0:25"))
			r.show(countdownDialog("0:20"))
			r.show(countdownDialog("0:15"))
			if *n != 1 {
				t.Fatal("countdown paged twice")
			}
			b := dialogWithCommand("echo B")
			if mode == "unanchored" {
				b = strings.Replace(b, " Bash command", " Tool", 1)
			}
			if mode == "lostKey" {
				phone(t, r, "", false, false)
				r.show(countdownDialog("0:14"))
			}
			r.show(b)
			if len(r.cards()) != 1 || r.cards()[0].ResolvedObs != 0 {
				t.Error("unsettled frame ended first card")
			}
			if mode == "unanchored" {
				r.show("more progress\n" + b)
			} else {
				r.sweep()
			}
			r.sweep()
			if o, total := cardCounts(r); o != 2 || total != 2 || *n != 2 {
				t.Fatal("missing new card or lost original")
			}
		})
	}
}
func TestPromptTranscriptProof(t *testing.T) {
	for _, mode := range []string{"claude", "codex", "codexAfterTurn"} {
		t.Run(mode, func(t *testing.T) {
			tool := mode
			if mode == "codexAfterTurn" {
				tool = "codex"
			}
			r, _ := confirmRig(t, tool)
			var path, answered string
			if tool == "claude" {
				path = filepath.Join(claudeConfigDir(), "projects", convertToClaudeDirName(r.se.Path), "cid.jsonl")
				mustWrite(t, path, mustRead(t, "testdata/claude/askq-pending.jsonl"))
				r.show(mustRead(t, "testdata/claude/askq-tabbed-pane.txt"))
				answered = mustRead(t, "testdata/claude/askq-answered.jsonl")
			} else {
				path = writeRollout(t, filepath.Join(r.se.Path, ".codex"), codex164ID, codex164ID)
				q := strings.ReplaceAll(mustRead(t, fixturePath("normal.jsonl")), normalCodexID, codex164ID)
				mustWrite(t, path, q)
				r.sweep()
				if mode == "codexAfterTurn" {
					q += "\n" + `{"timestamp":"2026-07-10T10:02:08Z","type":"event_msg","payload":{"type":"task_complete"}}`
				}
				answered = q + "\n" + `{"timestamp":"2026-07-10T10:02:09Z","type":"response_item","payload":{"type":"function_call_output","call_id":"question-1","output":"ok"}}` + "\n"
			}
			if len(r.cards()) != 1 || r.cards()[0].Kind != "question" {
				t.Fatal("no question")
			}
			r.s.push.record(pushPayload{SessionID: r.se.ID, Kind: "approval"})
			r.write("pane", "")
			mustWrite(t, path, answered)
			r.probe()
			ns := r.cards()
			if ns[1].ResolvedObs == 0 || ns[0].ResolvedObs != 0 || r.row().NeedsAttention {
				t.Error("result must close just its question and clear row")
			}
		})
	}
}
func TestPromptOpenCardNotTrimmed(t *testing.T) {
	r, _ := confirmRig(t, "claude")
	r.show(claudeDialog)
	id := r.cards()[0].ID
	for i := 0; i < notifKeep; i++ {
		r.s.push.record(pushPayload{Kind: "reply"})
	}
	for _, n := range r.s.push.listNotifs(notifKeep, "") {
		if n.ID == id {
			return
		}
	}
	t.Fatal("open card trimmed")
}

func TestPromptDeadPane(t *testing.T) {
	r, _ := confirmRig(t, "claude")

	r.show(claudeDialog)
	if len(r.cards()) != 1 {
		t.Fatal("no initial prompt")
	}
	r.write("meta", "100 %2 1\n")
	r.write("names", "fixture:100:%2\n")
	r.show(composer(t))
	check := func(dead bool) {
		t.Helper()
		if ns := r.cards(); len(ns) != 1 || (ns[0].ResolvedObs != 0) != dead {
			t.Fatalf("want dead=%v: %+v", dead, ns)
		}
	}
	check(false)
	r.write("fault", "")
	r.sweep()
	os.Remove(filepath.Join(r.se.Path, "fault"))
	r.s.tmux.ok()
	r.sweep()
	check(false)
	r.sweep()
	check(true)
}

// Only the fake CLI receives the simulated response; no live tmux writes.
func phone(t *testing.T, r *promptRig, next string, legacy, partial bool) {
	t.Helper()
	p := r.probe()
	r.write("next", next)
	r.s.cfg.bin, _ = fakeTmux(t, `cd "$PROMPT_DIR" || exit 1
case "$*" in
 *approve*) cp next pane; echo '{"verified":true,"key_sent":true}';;
 *send-keys*--text*) cp next pane;;
 *send-keys*--enter*) test ! -f partial;;
 *) exit 1;; esac`)
	if partial {
		r.write("partial", "")
	}
	body, _ := json.Marshal(attentionResponseRequest{SessionID: r.se.ID, AttentionID: p.ID, Action: "approve-once"})
	w := httptest.NewRecorder()
	req := httptest.NewRequest("POST", "/", strings.NewReader(string(body)))
	if legacy {
		r.s.handleApprove(w, req)
	} else {
		r.s.handleAttentionRespond(w, req)
	}
	if (w.Code == 200) == partial {
		t.Fatalf("phone status %d", w.Code)
	}
}
func TestPromptPhone(t *testing.T) {
	for _, mode := range []string{"idle", "partial", "legacy", "claude", "codex", "opencode", "unparsed"} {
		t.Run(mode, func(t *testing.T) {
			tool := "claude"
			if mode == "codex" || mode == "opencode" {
				tool = mode
			}
			r, n := confirmRig(t, tool)
			a, b := dialogWithCommand("echo A"), dialogWithCommand("echo B")
			var oc fakeOpencode
			if tool == "codex" {
				a = mustRead(t, obsDir+"codex.txt")
				b = strings.ReplaceAll(a, "staging", "development")
			}
			if tool == "opencode" {
				oc.sessions = []ocSession{mkOcSession("ses_b", r.se.Path, time.Unix(100, 0))}
				oc.perms = []ocPermission{{ID: "second", Action: "shell"}}
				oc.forms = []ocForm{{ID: "third", Title: "which?"}}
				r.s.oc.http.Transport = fixtureTransport{oc.handler(t)}
			}
			r.show(a)
			if len(r.cards()) < 1 {
				t.Fatal("no card")
			}
			if mode == "idle" {
				b = composer(t)
			}
			if mode == "unparsed" {
				b = "redrawing"
			}
			phone(t, r, b, mode == "legacy", mode == "partial")
			if mode == "idle" {
				if r.cards()[0].ResolvedObs == 0 {
					t.Fatal("no idle verdict")
				}
				return
			}
			if mode == "unparsed" {
				if r.cards()[0].ResolvedObs != 0 {
					t.Fatal("parser miss is not a receipt")
				}
				r.show(composer(t))
				if r.cards()[0].ResolvedObs == 0 {
					t.Fatal("idle did not resolve")
				}
				return
			}
			r.sweep()
			ns := r.cards()
			if mode == "partial" {
				r.sweep()
				if ns := r.cards(); len(ns) != 2 || ns[1].ResolvedObs != 0 {
					t.Fatal("partial answer used as proof")
				}
				return
			}
			if len(ns) != 2 || ns[0].ResolvedObs != 0 || ns[1].ResolvedObs == 0 || *n != 2 {
				t.Fatalf("no immediate replacement: %+v pushes=%d", ns, *n)
			}
		})
	}
}
