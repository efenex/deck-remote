package main

import (
	"context"
	"encoding/json"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// claudePermissionMarkers are strings that appear in a Claude permission dialog
// but not at an ordinary idle prompt. We require one of these to be on screen
// before sending the approve keystroke, so a stray "1"+Enter can never land in a
// live composer or a non-permission state. Claude-only by design (v0).
var claudePermissionMarkers = []string{
	"do you want to proceed",
	"do you want to make this edit",
	"do you want to create",
	"yes, allow always",
	"yes, and don't ask again",
	"allow once",
	"no, and tell claude what to do differently",
}

// claudeDialogWindow is how many non-blank lines at the bottom of the pane we
// look at for a live dialog: question, options, footer, plus room for the
// background-task and status rows Claude draws under it.
const claudeDialogWindow = 20

// claudeDialogSelector matches the highlighted numbered option of a live
// dialog ("❯ 1. Yes"); an idle composer never draws one.
var claudeDialogSelector = regexp.MustCompile(`(?m)^[\s│]*❯\s*\d+\.`)

// Only the latest cursor can belong to a live dialog. A composer beneath
// an old footer must invalidate it before we exclude the rows below it.
func claudeSelectedRow(lines []string) int {
	for i := len(lines) - 1; i >= 0 && i >= len(lines)-claudeDialogWindow; i-- {
		if claudeDialogSelector.MatchString(lines[i]) {
			return i
		}
		row := strings.TrimLeft(lines[i], " \t│")
		if strings.HasPrefix(row, "❯") || strings.HasPrefix(row, ">") {
			break
		}
	}
	return -1
}

// claudeCountdownRE matches ONLY Claude's literal unattended-session sentence (observed
// wording; only "block this request" has been seen), e.g.
// "⚠ Claude Code will automatically block this request in 0:16, to avoid holding up an
// unattended session". No free-text run and no line-tail wildcard: a command can never be
// partly swallowed, only a verbatim copy of the sentence itself. [\s│]+ between words lets a
// narrow terminal wrap it, also inside a box (Go's \s excludes │).
var claudeCountdownRE = regexp.MustCompile(`(?m)^[│ \t]*⚠[\s│]*Claude[\s│]+Code[\s│]+will[\s│]+automatically[\s│]+block[\s│]+this[\s│]+request[\s│]+in[\s│]+(\d+):(\d{2})(?:,[\s│]*to[\s│]+avoid[\s│]+holding[\s│]+up[\s│]+an[\s│]+unattended[\s│]+session\.?)?`)

// claudeNow is the clock behind a countdown's deadline (a test seam).
var claudeNow = time.Now

// stripClaudeCountdown removes the ticking auto-block line from the dialog at the bottom of a
// pane capture (the last claudeDialogWindow non-blank lines; the scrollback is left alone, so
// old text quoting the phrase can neither change the output nor set a deadline) and returns how
// long Claude says is left (-1 when there is no countdown).
func stripClaudeCountdown(pane string) (string, time.Duration) {
	lines := strings.Split(stripANSI(pane), "\n")
	start, seen := 0, 0
	for i := len(lines) - 1; i >= 0; i-- {
		if strings.TrimSpace(lines[i]) == "" {
			continue
		}
		if seen++; seen == claudeDialogWindow {
			start = i
			break
		}
	}
	head, tail := strings.Join(lines[:start], "\n"), strings.Join(lines[start:], "\n")
	remaining := time.Duration(-1)
	tail = claudeCountdownRE.ReplaceAllStringFunc(tail, func(m string) string {
		sub := claudeCountdownRE.FindStringSubmatch(m)
		min, _ := strconv.Atoi(sub[1])
		sec, _ := strconv.Atoi(sub[2])
		remaining = time.Duration(min*60+sec) * time.Second
		return ""
	})
	if start == 0 {
		return tail, remaining
	}
	return head + "\n" + tail, remaining
}

// isClaudePermissionPrompt reports whether a permission dialog is live at the
// bottom of the pane. The capture carries 2000 lines of scrollback, so matching
// anywhere in it would fire on an old dialog or on transcript text quoting a
// marker, and approve would then type "1"+Enter into the live composer.
func isClaudePermissionPrompt(pane string) bool {
	lines := cleanPaneLines(pane)
	if claudeSelectedRow(lines) < 0 {
		return false
	}
	low := strings.ToLower(strings.Join(lines[max(0, len(lines)-claudeDialogWindow):], "\n"))
	for _, m := range claudePermissionMarkers {
		if strings.Contains(low, m) {
			return true
		}
	}
	return false
}

// POST /api/rc/approve {sessionId, attentionId}: the older address of approve-once. It needs
// the ID of the card that was shown and runs the same code as /api/rc/attention/respond, so
// it can never approve something that was not on a card.
func (s *server) handleApprove(w http.ResponseWriter, r *http.Request) {
	var req attentionResponseRequest
	if json.NewDecoder(r.Body).Decode(&req) != nil {
		httpError(w, http.StatusBadRequest, "invalid body")
		return
	}
	s.respondAttention(w, r, attentionResponseRequest{
		SessionID: strings.TrimSpace(req.SessionID), Profile: strings.TrimSpace(req.Profile),
		AttentionID: strings.TrimSpace(req.AttentionID), Action: "approve-once",
	})
}

// approveWait is the pause between two looks at the screen after a key (a test seam).
var approveWait = 400 * time.Millisecond

// pollDialogCleared re-reads the pane a few times to confirm the permission
// dialog disappeared after the approve keystroke.
func (s *server) pollDialogCleared(ctx context.Context, id string) bool {
	for i := 0; i < 6; i++ {
		select {
		case <-ctx.Done():
			return false
		case <-time.After(approveWait):
		}
		pane, err := s.sessionPane(ctx, id)
		if err == nil && !isClaudePermissionPrompt(pane) {
			return true
		}
	}
	return false
}
