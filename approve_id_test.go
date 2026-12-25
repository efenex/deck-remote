package main

import (
	"context"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Reconstructed from the Dec 14 pane, including the rows outside the dialog.
const approvalPane = "testdata/claude/permission-with-subagents.txt"

func TestClaudeApprovalIDMovingRows(t *testing.T) {
	pane := mustRead(t, approvalPane)
	card := func(p string) attentionInfo {
		t.Helper()
		info, err := (claudeAdapter{}).Attention(context.Background(), sessionInfo{}, p, true)
		if err != nil || !info.Pending || info.Kind != "approval" || info.ID == "" {
			t.Fatalf("missing approval: %+v %v", info, err)
		}
		return info
	}
	base := card(pane)
	if base.ExpiresAt == 0 || !strings.Contains(base.Text, "Dangerous rm") || !strings.Contains(base.Text, "set -eu") {
		t.Fatal("lost the deadline, warning or command")
	}
	for name, next := range map[string]string{
		"countdown": strings.Replace(pane, "1:26", "1:02", 1),
		"spinner":   strings.Replace(pane, "22m 15s · ↓ 16.8k", "22m 39s · ↓ 17.1k", 1),
		"tasks":     strings.Replace(pane, "2/4 · 22s", "3/4 · 46s", 1) + "  ◯ Inspect candidates · 9s\n",
	} {
		if got := card(next); got.ID != base.ID || got.Text != base.Text {
			t.Errorf("%s changed the card: %s -> %s", name, base.ID, got.ID)
		}
	}
	// Independent real capture, with the older footer and a live workflow below.
	real := mustRead(t, "testdata/claude/permission-with-background-task.txt")
	if card(real).ID != card(strings.Replace(real, "22s", "23s", 1)).ID {
		t.Error("workflow progress changed the approval ID")
	}
	if card(claudeDialog).ID != card("✻ Blanching… (1s · ↓ 2 tokens)\n"+claudeDialog+"  4 background tasks\n").ID {
		t.Error("rows around a boxed dialog changed the approval ID")
	}

	// Never filter UI-like text inside a command, even above the old 16-row cutoff.
	cmd := "cat <<'EOF'\n─────────────────\n✻ Blanching… (1s · ↓ 2 tokens)\n" + strings.Repeat("data\n", 16) + "EOF"
	body := card(dialogWithCommand(cmd))
	for _, edit := range []string{strings.Replace(cmd, "cat", "cut", 1), strings.Replace(cmd, "1s", "2s", 1)} {
		if card(dialogWithCommand(edit)).ID == body.ID {
			t.Error("changed command shares the original ID")
		}
	}
}

func TestClaudeApproveOnceMovingRows(t *testing.T) {
	pane := mustRead(t, approvalPane)
	next := strings.NewReplacer("1:26", "1:02", "22m 15s", "22m 39s", "16.8k", "17.1k", "2/4 · 22s", "3/4 · 46s").Replace(pane)
	last := strings.NewReplacer("1:02", "1:01", "22m 39s", "22m 40s", "46s", "47s").Replace(next)
	for _, tc := range []struct {
		name, first, second string
		wantErr             string
	}{
		{"live", next, last, ""},
		{"compatibility", pane, next, ""},
		{"command", strings.Replace(pane, "set -eu", "set -ex", 1), pane, "approval dialog changed or cleared"},
		{"options before key", pane, strings.Replace(pane, "2. No", "2. Never", 1), "approval dialog changed"},
		{"cleared", idlePrompt, idlePrompt, "approval dialog changed or cleared"},
		{"composer below old dialog", pane + idlePrompt, pane + idlePrompt, "approval dialog changed or cleared"},
		{"draft below old dialog", pane + "❯ new task\n", pane + "❯ new task\n", "approval dialog changed or cleared"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			t.Setenv("PANE_DIR", dir)
			mustWrite(t, filepath.Join(dir, "first"), tc.first)
			mustWrite(t, filepath.Join(dir, "second"), tc.second)
			tmux, _ := fakeTmux(t, `case "$*" in
  *capture-pane*)
    for p in "$PANE_DIR/first" "$PANE_DIR/second"; do
      if test -f "$p"; then cat "$p"; mv "$p" "$p.used"; exit 0; fi
    done
    echo '❯ ';;
  *) exit 1;;
esac`)
			ad, log := fakeTmux(t, "exit 0")
			s := testServer(t, config{tmuxBin: tmux, bin: ad})
			se := sessionInfo{ID: "s1", Tool: "claude", TmuxSession: "test"}
			s.lists.m["default"] = listCacheEntry{sessions: []sessionInfo{se}, at: time.Now()}
			ctx := context.Background()
			a := claudeAdapter{s}
			card, _ := a.Attention(ctx, se, pane, true)
			if tc.name == "compatibility" {
				rec := httptest.NewRecorder()
				s.handleApprove(rec, httptest.NewRequest("POST", "/api/rc/approve", strings.NewReader(`{"sessionId":"s1","attentionId":"`+card.ID+`"}`)))
				if !strings.Contains(rec.Body.String(), `"responded":true`) {
					t.Fatal(rec.Body.String())
				}
			} else {
				res, err := a.RespondAttention(ctx, se, attentionResponseRequest{AttentionID: card.ID, Action: "approve-once"})
				if tc.wantErr != "" {
					if err == nil || err.Error() != tc.wantErr || res.Responded {
						t.Errorf("want %q, got %+v %v", tc.wantErr, res, err)
					}
					if _, err := os.Stat(log); !os.IsNotExist(err) {
						t.Error("unexpected agent-deck call on refusal")
					}
					return
				}
				if err != nil || !res.Responded || !res.Cleared {
					t.Fatalf("approve-once: %+v %v", res, err)
				}
			}
			keys := mustLines(t, log)
			if len(keys) != 2 || !strings.Contains(keys[0], "--text 1 --primary") || !strings.Contains(keys[1], "--enter") {
				t.Fatalf("want 1 then Enter, got %q", keys)
			}
		})
	}
}
