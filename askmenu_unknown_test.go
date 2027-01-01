package main

import (
	"context"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// The next time Claude Code draws its menu anew, the phone must not stay silent, as it did from 2.1.353
// on: the transcript says that a question waits, so the card shows it and says why it cannot be answered here.
func TestUnknownMenuIsShownAndNeverAnswered(t *testing.T) {
	dir := t.TempDir()
	menu := filepath.Join(dir, "pane")
	t.Setenv("FAKE_ADECK_PANE", menu)
	t.Setenv("CLAUDE_CONFIG_DIR", dir)
	bin, log := fakeAdeckBinary(t)
	s := testServer(t, config{bin: bin, tmuxBin: "/nonexistent", homeDir: t.TempDir()})
	se := sessionInfo{ID: "m1", Title: "menu", Tool: "claude", Path: "/work/proj", ClaudeSessionID: "cid-1"}
	s.lists.m["default"] = listCacheEntry{sessions: []sessionInfo{se}, at: time.Now().Add(time.Hour)}
	mustMkdir(t, filepath.Join(dir, "projects", "-work-proj"))
	transcript := filepath.Join(dir, "projects", "-work-proj", "cid-1.jsonl")
	mustWrite(t, transcript, mustRead(t, "testdata/claude/askq-pending.jsonl"))
	a := claudeAdapter{s}
	see := func(pane string) attentionInfo {
		t.Helper()
		mustWrite(t, menu, pane)
		info, err := a.Attention(context.Background(), se, pane, true)
		if err != nil {
			t.Fatal(err)
		}
		return info
	}
	rule := strings.Repeat("─", 60) + "\n"
	for name, pane := range map[string]string{
		"another head":  rule + "  Question 1 of 3: Leaf rule\n\n  ❯ 1. Strict\n    2. Loose\n\n  ↑/↓ move · enter choose · esc to cancel\n",
		"another foot":  rule + "  Leaf rule\n  ❯ 1. Strict\n    2. Loose\n\n  press a number\n",
		"no numbers":    rule + "  Leaf rule\n  ● Strict\n  ○ Loose\n\n  space picks · esc to cancel\n",
		"known, broken": strings.Replace(askFixturePane(t), "❯ 1.", "❯ 9.", 1),
	} {
		t.Run(name, func(t *testing.T) {
			info := see(pane)
			if !info.Pending || info.Kind != "question" || !info.ReadOnly || len(info.Questions) == 0 || info.ReadOnlyReason == "" && name != "known, broken" {
				t.Fatalf("card %+v", info)
			}
			if name != "known, broken" && (info.ReadOnlyReason != unknownMenuReason || len(info.Actions) != 0 || len(info.Questions) != 3 || info.ID != "claude-askq-toolu_018wyfyM59T6cyD6GSftuUeb") {
				t.Errorf("card %+v", info)
			}
			mustWrite(t, log, "")
			for _, action := range []string{"answer", "submit", "approve-once"} {
				req := attentionResponseRequest{AttentionID: info.ID, Action: action, MenuState: info.MenuState,
					Answers: []attentionAnswer{{ID: "q0", Answer: "x"}, {ID: "q1", Answer: "x"}, {ID: "q2", Answer: "x"}}}
				if res, err := a.RespondAttention(context.Background(), se, req); err == nil {
					t.Errorf("%s was accepted: %+v", action, res)
				}
			}
			if keys := mustRead(t, log); strings.Contains(keys, "send") {
				t.Errorf("keys went out: %s", keys)
			}
		})
	}
	// Not a menu that waits: the prompt is back, Claude works, or nothing was drawn.
	for name, pane := range map[string]string{
		"idle": idlePrompt, "works": "⏺ thinking about it\n✻ Cooking… (3s · esc to interrupt)\n", "blank": " \n\n", "text": "⏺ here is a list\n  1. one\n  2. two\n",
	} {
		if info := see(pane); info.Pending {
			t.Errorf("%s: %+v", name, info)
		}
	}
	// Claude writes some questions down only when they are answered, and its other lists never: then the
	// screen alone says that something waits, when the cursor and the way out are both its live end.
	mustWrite(t, transcript, mustRead(t, "testdata/claude/askq-answered.jsonl"))
	plan := rule + " Ready to code?\n Here is the plan:\n" + strings.Repeat("╌", 60) + "\n Rename one file.\n" + rule +
		" Would you like to proceed?\n ❯ 1. Yes, and use auto mode\n   2. Yes, manually approve edits\n   3. Tell Claude what to change\n\n ctrl+g to edit in nano · esc to cancel\n"
	info := see(plan)
	if !info.Pending || !info.ReadOnly || len(info.Actions) != 0 || info.ReadOnlyReason != unknownMenuReason || len(info.Questions) != 1 ||
		info.Questions[0].Question != "Would you like to proceed?" || len(info.Questions[0].Options) != 3 {
		t.Errorf("plan: %+v", info)
	}
	if moved := see(strings.NewReplacer("❯ 1.", "  1.", "  2.", "❯ 2.").Replace(plan)); moved.ID != info.ID || moved.frame != info.frame {
		t.Error("a moved cursor makes another prompt")
	}
	mustWrite(t, log, "")
	for _, action := range []string{"answer", "submit", "dismiss", "approve-once"} {
		if _, err := a.RespondAttention(context.Background(), se, attentionResponseRequest{AttentionID: info.ID, Action: action, Answers: []attentionAnswer{{ID: "q0", Answer: "Yes, and use auto mode"}}}); err == nil {
			t.Errorf("%s was accepted", action)
		}
	}
	if keys := mustRead(t, log); strings.Contains(keys, "send") {
		t.Errorf("keys went out: %s", keys)
	}
	for name, pane := range map[string]string{
		"a setting":     " Select model\n   4. Small\n ❯ 5. Large ✔\n\n ↑/↓ to navigate · s to use this session only · enter to save · esc to cancel\n",
		"only a cursor": "⏺ notes\n ❯ 1. one\n   2. two\n", "only the words": "⏺ press esc to cancel\n", "above the prompt": plan + idlePrompt, "above work": plan + "✻ Cooking… (3s · esc to interrupt)\n",
	} {
		if info := see(pane); info.Pending {
			t.Errorf("%s: %+v", name, info)
		}
	}
}

// One card and one push when such a menu stays, none when it was only a redraw.
func TestUnknownMenuRingsOnceItStands(t *testing.T) {
	odd := strings.Repeat("─", 60) + "\n Ready to code?\n\n ❯ 1. Yes\n   2. No\n\n ctrl+g to edit · esc to cancel\n"
	r, pushes := confirmRig(t, "claude")
	r.write("pane", odd)
	r.sweep()
	if len(r.cards()) != 0 || *pushes != 0 {
		t.Fatalf("a card at first sight: %+v", r.cards())
	}
	for range 3 {
		r.sweep()
	}
	if cards := r.cards(); len(cards) != 1 || *pushes != 1 || cards[0].Kind != "question" {
		t.Fatalf("%d pushes, cards %+v", *pushes, cards)
	}
	if row, _ := r.s.attn.get(r.se.ID); !row.Pending || !row.ReadOnly || row.ReadOnlyReason != unknownMenuReason {
		t.Errorf("row %+v", row)
	}
	// The menu that is known comes up half drawn first: only its own card.
	r, pushes = confirmRig(t, "claude")
	known := claudeFixture(t, "askm-tabs.txt")
	r.write("pane", strings.Replace(known, "  Ask  Colour   Size   Submit", "", 1))
	r.sweep()
	r.write("pane", known)
	for range 2 {
		r.sweep()
	}
	if row, _ := r.s.attn.get(r.se.ID); len(r.cards()) != 1 || *pushes != 1 || row.ReadOnly {
		t.Errorf("%d pushes, cards %+v, row %+v", *pushes, r.cards(), row)
	}
	// Its next page and its review ring no second time.
	for _, f := range []string{"askm-tabs-digit.txt", "askm-tabs-review.txt"} {
		r.write("pane", claudeFixture(t, f))
		r.sweep()
		r.sweep()
	}
	if row, _ := r.s.attn.get(r.se.ID); len(r.cards()) != 1 || *pushes != 1 || !slices.Contains(row.Actions, "submit") {
		t.Errorf("%d pushes, cards %+v, row %+v", *pushes, r.cards(), row)
	}
}
