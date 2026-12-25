package main

import (
	"context"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// Real screens of Claude Code 2.1.358 in manual mode, read the way the server reads them
// (capture-pane -p -e -S -2000) on 2026-12-25. before1 and before2 are the same waiting dialog
// three seconds apart, after is the screen three seconds after the single key "1", which ran the
// command or made the edit each time. Home folder, plan name and status line were replaced.
func TestLiveClaudePermission(t *testing.T) {
	for _, tc := range []struct {
		name  string
		texts []string // rows the card must hold
		ticks []string // rows above the dialog that differ between the two looks
	}{
		{"command", []string{"Bash command", "touch a.txt", "1. Yes"}, nil},
		{"edit", []string{"Edit file", "notes.txt", "2 -beta", "2 +beta one", "3 +beta two", "5  delta", "1. Yes"}, nil},
		// A subagent asks while the main turn runs a command of its own.
		{"counting", []string{"Bash command · from the general-purpose agent", "touch f.txt", "1. Yes"}, []string{"$ sleep 55 (12s)", "$ sleep 55 (15s)"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			look := func(s string) string {
				return mustRead(t, "testdata/claude/live-permission/"+tc.name+"-"+s+".ansi")
			}
			before1, before2, after := look("before1"), look("before2"), look("after")
			card := func(pane string) attentionInfo {
				t.Helper()
				info, err := (claudeAdapter{}).Attention(context.Background(), sessionInfo{}, pane, true)
				if err != nil || !info.Pending || info.Kind != "approval" || info.ID == "" {
					t.Fatalf("no approval card: %+v %v", info, err)
				}
				if info.ReadOnly || info.unanchored || !slices.Equal(info.Actions, []string{"approve-once"}) {
					t.Fatalf("not whole and approvable: %+v", info)
				}
				for _, want := range tc.texts {
					if !strings.Contains(info.Text, want) {
						t.Errorf("the card lacks %q:\n%s", want, info.Text)
					}
				}
				return info
			}
			first, second := card(before1), card(before2)
			if first.ID != second.ID || first.Text != second.Text {
				t.Errorf("the same dialog got two cards: %s and %s", first.ID, second.ID)
			}
			if len(tc.ticks) > 0 {
				for i, pane := range []string{before1, before2} {
					if !strings.Contains(stripANSI(pane), tc.ticks[i]) {
						t.Errorf("look %d has no %q", i+1, tc.ticks[i])
					}
				}
				if strings.Contains(first.Text, "sleep 55") {
					t.Error("a counting row is on the card")
				}
			}
			if info, _ := (claudeAdapter{}).Attention(context.Background(), sessionInfo{}, after, true); info.Kind == "approval" {
				t.Errorf("answered, but still an approval: %+v", info)
			}

			// The whole road: the card of the first look, approved on the second, gone on the third.
			defer func(d time.Duration) { approveWait = d }(approveWait)
			approveWait = time.Millisecond
			dir := t.TempDir()
			t.Setenv("PANE_DIR", dir)
			mustWrite(t, filepath.Join(dir, "before"), before2)
			mustWrite(t, filepath.Join(dir, "after"), after)
			keyed := filepath.Join(dir, "keyed")
			tmux, _ := fakeTmux(t, `case "$*" in
  *capture-pane*) if test -f "$PANE_DIR/keyed"; then cat "$PANE_DIR/after"; else cat "$PANE_DIR/before"; fi;;
  *) exit 1;;
esac`)
			ad, log := fakeTmux(t, "touch "+keyed)
			s := testServer(t, config{tmuxBin: tmux, bin: ad})
			se := sessionInfo{ID: "s1", Tool: "claude", TmuxSession: "test"}
			s.lists.m["default"] = listCacheEntry{sessions: []sessionInfo{se}, at: time.Now()}
			res, err := claudeAdapter{s}.RespondAttention(context.Background(), se, attentionResponseRequest{AttentionID: first.ID, Action: "approve-once"})
			if err != nil || !res.Responded || !res.Cleared {
				t.Fatalf("approve-once: %+v %v", res, err)
			}
			if keys := mustLines(t, log); len(keys) != 1 || !strings.Contains(keys[0], "--text 1 --primary") {
				t.Fatalf("want the single key 1, got %q", keys)
			}
		})
	}
}
