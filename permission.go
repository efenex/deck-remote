package main

import (
	"net/http"
	"regexp"
	"strings"
	"time"
)

// GET /api/rc/permission?id=<id> — report whether a REAL Claude permission
// dialog is currently on the session's pane, and if so return the actual dialog
// text. The PWA surfaces the Approve affordance ONLY when {pending:true}, with
// this text — so approval is never driven by agent-deck's (unreliable) status,
// and the user always sees exactly what they're approving.
//
// Best-effort: if the pane can't be read (e.g. the registry's tmux name is stale
// for a churning session) it returns {pending:false, unavailable:true} rather
// than guessing.
func (s *server) handlePermission(w http.ResponseWriter, r *http.Request) {
	id := r.URL.Query().Get("id")
	if id == "" {
		httpError(w, http.StatusBadRequest, "missing id")
		return
	}
	ctx, cancel := cliCtx(withProfile(r.Context(), reqProfile(r)), 12*time.Second)
	defer cancel()

	se, err := s.findSession(ctx, id)
	if err != nil {
		httpError(w, http.StatusNotFound, err.Error())
		return
	}
	if !structuredHarness(se.Tool) {
		writeJSON(w, http.StatusOK, map[string]any{"pending": false, "unavailable": true})
		return
	}
	pane, err := s.sessionPane(ctx, se.ID)
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{"pending": false, "unavailable": true})
		return
	}
	info, infoErr := s.adapterFor(se).Attention(ctx, se, pane, true)
	if infoErr != nil || info.Unavailable {
		writeJSON(w, http.StatusOK, map[string]any{"pending": false, "unavailable": true})
		return
	}
	if !info.Pending || info.Kind != "approval" {
		writeJSON(w, http.StatusOK, map[string]any{"pending": false})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"pending": true, "text": info.Text, "attentionId": info.ID, "actions": info.Actions})
}

var claudeDialogFrame = regexp.MustCompile(`^(?:─{6,}|╭─+╮)$`)
var claudeDialogBottom = regexp.MustCompile(`(?i)^(?:╰─+╯|esc to cancel\b.*|tab to amend\b.*esc to cancel)$`)

// Prefer the Bash heading over a horizontal rule. A multiline command
// can itself contain rules, spinner text or even a copy of the heading.
func claudeDialogStart(lines []string, selected int) int {
	start := -1
	for i := selected - 1; i >= 0 && i >= selected-claudeMenuMax; i-- {
		if claudeDialogSelector.MatchString(lines[i]) {
			break
		}
		if lines[i] == " Bash command" || lines[i] == "Bash command" {
			start = i
		} else if start < 0 && claudeDialogFrame.MatchString(lines[i]) {
			start = i
		}
	}
	return start
}

// dialogExcerpt supplies both the card and its ID. Anchor both edges to the
// live selector so progress above or below cannot change the fingerprint or
// push the first lines of a long command out of it.
func dialogExcerpt(pane string) string { text, _ := dialogExcerptAnchor(pane); return text }
func dialogExcerptAnchor(pane string) (string, bool) {
	lines := cleanPaneLines(pane)
	selected := claudeSelectedRow(lines)
	if start := claudeDialogStart(lines, selected); start >= 0 {
		for end := selected + 1; end < len(lines); end++ {
			if claudeDialogBottom.MatchString(strings.TrimSpace(lines[end])) {
				return strings.Join(lines[start:end+1], "\n"), true
			}
		}
	}
	// Unrecognized layout: keep the previous excerpt, including any
	// uncertain surrounding rows, rather than guessing what can be omitted.
	return strings.Join(lines[max(0, len(lines)-16):], "\n"), false
}
