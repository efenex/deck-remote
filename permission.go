package main

import (
	"errors"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"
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
	writeJSON(w, http.StatusOK, map[string]any{"pending": true, "text": info.Text, "attentionId": info.ID, "actions": info.Actions, "readOnly": info.ReadOnly, "readOnlyReason": info.ReadOnlyReason})
}

// partialReason is the card's text for a request that is not wholly visible. Such a card
// carries no action, and refusePartial makes the server say no as well.
const partialReason = "Only part of this request is visible: open the terminal"

var errPartialRequest = errors.New(partialReason)

// partial strips every action from an approval the server cannot show whole.
func (info attentionInfo) partial() attentionInfo {
	info.Actions, info.ReadOnly, info.ReadOnlyReason = nil, true, partialReason
	return info
}

var (
	claudeDialogFrame  = regexp.MustCompile(`^(?:─{6,}|╭─+╮)$`)
	claudeDialogBottom = regexp.MustCompile(`(?i)^(?:╰─+╯|esc to cancel\b.*|tab to amend\b.*esc to cancel)$`)
	claudeHeading      = regexp.MustCompile(`^ ?(?:Bash command|Edit file|Create file|Write file)$`)
	// A row of the conversation. Claude indents everything inside a dialog, so the live
	// dialog is always below the last one of these.
	claudeOutsideRow = regexp.MustCompile(`^[⏺●] `)
	// "… +12 lines": the harness itself left rows out.
	elidedRow = regexp.MustCompile(`(?i)^[\s│]*(?:…|\.\.\.)\s*\+?\s*\d+\s+(?:more\s+)?(?:lines?|rows?)\b`)
)

// claudeDialogStart finds the first row of the live dialog in the whole capture, or -1.
// Between the conversation and the selector the UPPERMOST possible start wins: a command
// can contain a rule and a heading of its own, and taking a lower one would hide what is
// above it. region is where the search ended.
func claudeDialogStart(lines []string, selected int) (start, region int) {
	for region = selected; region > 0 && !claudeOutsideRow.MatchString(lines[region-1]); region-- {
	}
	var starts []int
	widest := 0
	for i := selected - 1; i >= region; i-- {
		next := lines[i+1]
		switch {
		case claudeHeading.MatchString(lines[i]):
			if i == region || !claudeDialogFrame.MatchString(lines[i-1]) {
				starts = append(starts, i)
			}
		case !claudeDialogFrame.MatchString(lines[i]):
		case strings.HasPrefix(lines[i], "╭") && strings.HasPrefix(next, "│"), claudeHeading.MatchString(next),
			// An unknown heading counts only under a rule as wide as the dialog.
			len(next) > 1 && next[0] == ' ' && next[1] != ' ' && utf8.RuneCountInString(lines[i]) >= widest:
			starts = append(starts, i)
		}
		widest = max(widest, utf8.RuneCountInString(lines[i]))
	}
	if len(starts) == 0 {
		return -1, region
	}
	slices.Reverse(starts)
	// A dialog taller than the screen leaves copies of its first rows behind when it is
	// redrawn. A copy that the next start repeats row for row hides nothing.
	for len(starts) > 1 {
		copied := lines[starts[0]:starts[1]]
		rest := lines[starts[1] : selected+1]
		if len(copied) > len(rest) || !slices.Equal(copied, rest[:len(copied)]) {
			break
		}
		starts = starts[1:]
	}
	return starts[0], region
}

// claudeDialogEnd is the footer below the selector, or -1. A narrow terminal wraps it.
func claudeDialogEnd(lines []string, selected int) int {
	for i := selected + 1; i < len(lines); i++ {
		row := ""
		for j := i; j < min(i+3, len(lines)); j++ {
			row = strings.TrimSpace(row + " " + strings.TrimSpace(lines[j]))
			if claudeDialogBottom.MatchString(row) {
				return j
			}
		}
	}
	return -1
}

// screenToDialogEnd is everything from the top of the capture to the live dialog's footer,
// without the ticking countdown. Rows below it (background tasks) move on their own.
func screenToDialogEnd(pane string) (string, bool) {
	stable, _ := stripClaudeCountdown(pane)
	lines := cleanPaneLines(stable)
	selected := claudeSelectedRow(lines)
	if selected < 0 {
		return "", false
	}
	end := claudeDialogEnd(lines, selected)
	return strings.Join(lines[:end+1], "\n"), end >= 0
}

type claudeDialogText struct {
	text  string // what the card shows
	uncut string // what its ID is made from
	// anchored: both edges were found. whole: and nothing between them is left out.
	anchored, whole bool
}

// readClaudeDialog supplies both the card and its ID. Anchor both edges to the
// live selector so progress above or below cannot change the fingerprint or
// push the first lines of a long command out of it.
func readClaudeDialog(pane string) claudeDialogText {
	lines := cleanPaneLines(pane)
	selected := claudeSelectedRow(lines)
	start, region := claudeDialogStart(lines, max(0, selected))
	if end := claudeDialogEnd(lines, selected); selected >= 0 && start >= 0 && end >= 0 {
		rows := lines[start : end+1]
		text := strings.Join(rows, "\n")
		return claudeDialogText{text: text, uncut: text, anchored: true, whole: !slices.ContainsFunc(rows, elidedRow.MatchString)}
	}
	// Unrecognized layout: show the last rows, including any uncertain
	// surrounding ones, rather than guessing what can be omitted.
	return claudeDialogText{
		text:  strings.Join(lines[max(0, len(lines)-16):], "\n"),
		uncut: strings.Join(lines[min(region, max(0, len(lines)-16)):], "\n"),
	}
}
