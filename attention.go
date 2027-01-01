package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

type attentionOption struct {
	Label       string `json:"label"`
	Description string `json:"description,omitempty"`
}

type attentionQuestion struct {
	// AllowCustom opts OpenCode fields into free-form input; other harnesses retain their defaults.
	AllowCustom bool              `json:"allowCustom,omitempty"`
	MultiSelect bool              `json:"multiSelect,omitempty"`
	Header      string            `json:"header"`
	ID          string            `json:"id"`
	Question    string            `json:"question"`
	Options     []attentionOption `json:"options,omitempty"`
}

type attentionInfo struct {
	Obs      int64  `json:"obs,omitempty"`
	PromptID string `json:"promptId,omitempty"`
	// Evidence stays server-side. A nil listed slice is NOT an empty service listing.
	pane, frame, transcriptID string
	what                      string    // prompt_kind.go: a fixed string for the notification, "" = not recognised
	hold                      string    // prompt_hold.go: the kind under which its push may wait, "" = never
	firstSeen                 time.Time // ledger: when this prompt was first read, set for its card
	seenAt                    time.Time // ledger row: when this prompt was last read off a live source
	sole, unanchored          bool
	answered, listed, gone    []string
	page                      bool                // the questions are the one page on the screen (askpage.go)
	unread                    bool                // a list waits that is not known here, or is being redrawn (unknownMenuInfo)
	MenuState                 string              `json:"menuState,omitempty"`
	Pending                   bool                `json:"pending"`
	Kind                      string              `json:"kind,omitempty"` // approval | question
	ID                        string              `json:"id,omitempty"`
	Text                      string              `json:"text,omitempty"`
	Questions                 []attentionQuestion `json:"questions,omitempty"`
	Actions                   []string            `json:"actions,omitempty"`
	// ExpiresAt (unix seconds) is when the harness will auto-block the request itself
	// (Claude's "will automatically block this request in M:SS" unattended-session timer).
	ExpiresAt   int64 `json:"expiresAt,omitempty"`
	Unavailable bool  `json:"unavailable,omitempty"`
	// ReadOnly: shown to the operator but not answerable from here (Claude's
	// AskUserQuestion menu is answered in the terminal).
	ReadOnly bool `json:"readOnly,omitempty"`
	// ReadOnlyReason says why, so the card can show it at once instead of an answer form that fails.
	ReadOnlyReason string `json:"readOnlyReason,omitempty"`
}

type attentionAnswer struct {
	ID      string `json:"id"`
	Answer  string `json:"answer"`
	Options []int  `json:"options,omitempty"` // multi-select: 1-based rows; Answer is optional Other text
}

type attentionResponseRequest struct {
	pane        string            // server-side target, never trusted from the request body
	MenuState   string            `json:"menuState,omitempty"`
	SessionID   string            `json:"sessionId"`
	Profile     string            `json:"profile"`
	AttentionID string            `json:"attentionId"`
	Action      string            `json:"action"`
	Answers     []attentionAnswer `json:"answers"`
}

type attentionResponseResult struct {
	verified      bool   // explicit service receipt, not a local parser miss
	attentionInfo        // fresh post-response observation; Cleared describes the action only
	SessionID     string `json:"sessionId"`
	AttentionID   string `json:"attentionId,omitempty"`
	Responded     bool   `json:"responded"`
	Cleared       bool   `json:"cleared,omitempty"`
	Reason        string `json:"reason,omitempty"`
}

func (s *server) handleAttention(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.URL.Query().Get("id"))
	if id == "" {
		httpError(w, http.StatusBadRequest, "missing id")
		return
	}
	ctx, cancel := cliCtx(withOperatorLane(withProfile(r.Context(), reqProfile(r))), 12*time.Second)
	defer cancel()
	se, err := s.findSession(ctx, id)
	if err != nil {
		httpError(w, http.StatusNotFound, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, s.probeAttention(ctx, se))
}

func (s *server) handleAttentionRespond(w http.ResponseWriter, r *http.Request) {
	var req attentionResponseRequest
	if json.NewDecoder(r.Body).Decode(&req) != nil {
		httpError(w, http.StatusBadRequest, "invalid body")
		return
	}
	req.SessionID = strings.TrimSpace(req.SessionID)
	req.Profile = strings.TrimSpace(req.Profile)
	req.AttentionID = strings.TrimSpace(req.AttentionID)
	req.Action = strings.TrimSpace(req.Action)
	s.respondAttention(w, r, req)
}

// respondAttention is the one way from a phone to a waiting prompt: both routes end here.
func (s *server) respondAttention(w http.ResponseWriter, r *http.Request, req attentionResponseRequest) {
	if req.SessionID == "" || req.AttentionID == "" {
		httpError(w, http.StatusBadRequest, "sessionId and attentionId required")
		return
	}
	timeout := 25 * time.Second
	parent := r.Context()
	if req.Action == "answer" {
		timeout = 150 * time.Second // a key batch per question, each re-verified against a paced pane capture
		// The walk outlives the HTTP request: a phone that gives up (slow host, network blip) must not
		// cancel it between two tabs and leave the menu half answered (2026-10-31: 3 of 4). Its
		// outcome reaches the phone as an attention-result event as well.
		parent = context.WithoutCancel(parent)
	}
	ctx, cancel := cliCtx(withOperatorLane(withProfile(parent, req.Profile)), timeout)
	defer cancel()
	se, err := s.findSessionNow(ctx, req.SessionID)
	if err != nil {
		httpError(w, http.StatusNotFound, err.Error())
		return
	}
	target := s.responseTarget(se.ID, req.AttentionID)
	req.pane = target.pane
	result, err := s.adapterFor(se).RespondAttention(ctx, se, req)
	if err != nil {
		body := map[string]any{"error": err.Error()}
		var partial *askPartialError
		if errors.As(err, &partial) {
			body["done"], body["total"] = partial.Done, partial.Total
		}
		if req.Action == "answer" && !errors.Is(err, errAskBusy) {
			ev := map[string]any{
				"type": "attention-result", "sessionId": se.ID, "attentionId": req.AttentionID,
				"responded": false, "error": err.Error(), "ts": time.Now().Unix(),
			}
			if partial != nil {
				ev["done"], ev["total"] = partial.Done, partial.Total
			}
			s.hub.publish(ev)
		}
		writeJSON(w, http.StatusConflict, body)
		return
	}
	result.attentionInfo = s.afterResponse(ctx, se, target, result)
	s.hub.publish(map[string]any{
		"type": "attention-result", "sessionId": se.ID,
		"attentionId": req.AttentionID, "responded": result.Responded,
		"cleared": result.Cleared, "reason": result.Reason, "ts": time.Now().Unix(),
	})
	writeJSON(w, http.StatusOK, result)
}

var codexChoiceRE = regexp.MustCompile(`^\s*([›>•*]?)\s*([0-9]+)[.)]\s+(.+?)\s*$`)

type codexDialogChoice struct {
	Index    int
	Label    string
	Selected bool
}

type codexDialog struct {
	Text       string
	ID         string
	frame      string
	Choices    []codexDialogChoice
	SelectedAt int
	Partial    bool // not all of it is on the screen, or its start is not certain
}

func parseCodexChoices(pane string) []codexDialogChoice {
	lines := strings.Split(stripANSI(pane), "\n")
	if len(lines) > 30 {
		lines = lines[len(lines)-30:]
	}
	choices := []codexDialogChoice{}
	for _, line := range lines {
		m := codexChoiceRE.FindStringSubmatch(line)
		if m == nil {
			continue
		}
		idx := 0
		_, _ = fmt.Sscanf(m[2], "%d", &idx)
		choices = append(choices, codexDialogChoice{
			Index: idx, Label: strings.TrimSpace(m[3]), Selected: m[1] != "",
		})
	}
	return choices
}

var (
	// codexPhrase is any row that could be a dialog's title, codexTitle one that is.
	codexPhrase = regexp.MustCompile(`(?i)would you like to run|do you want to approve|needs your approval|approve this command`)
	codexTitle  = regexp.MustCompile(`(?i)^ {0,2}(?:would you like to run\b|do you want to approve\b|approve this command\b|[^\s:][^:]*\bneeds your approval\.?\s*$)`)
	// A row of the conversation or the composer. Codex indents everything inside a
	// dialog, so the live one is always below the last of these.
	codexOutsideRow = regexp.MustCompile(`^(?:[•›✔✗✘■⚠└╭╰│]|─{3,})`)
	codexFooter     = regexp.MustCompile(`(?i)^\s*press enter to confirm\b`)
	// Codex itself leaves rows out of a dialog taller than the screen.
	codexElided = regexp.MustCompile(`(?i)\[(?:…|\.\.\.)\s*\d+ lines?\]|ctrl ?\+ ?a (?:to )?view all`)
)

// codexMenu is the numbered menu that ends the capture: its choices and first row.
func codexMenu(lines []string) (choices []codexDialogChoice, first, last int, ok bool) {
	last = len(lines) - 1
	for ; last >= 0 && codexChoiceRE.FindStringSubmatch(lines[last]) == nil; last-- {
		if codexOutsideRow.MatchString(lines[last]) {
			return nil, 0, 0, false // answered: the conversation or the composer is below it
		}
	}
	for first = last; first >= 0; first-- {
		m := codexChoiceRE.FindStringSubmatch(lines[first])
		if m == nil {
			if strings.HasPrefix(lines[first], "   ") || strings.TrimSpace(lines[first]) == "" {
				continue // the rest of a wrapped choice
			}
			return nil, 0, 0, false
		}
		n, _ := strconv.Atoi(m[2])
		if len(choices) > 0 && n != choices[0].Index-1 {
			return nil, 0, 0, false
		}
		choices = append([]codexDialogChoice{{Index: n, Label: strings.TrimSpace(m[3]), Selected: m[1] != ""}}, choices...)
		if n == 1 {
			return choices, first, last, len(choices) >= 2
		}
	}
	return nil, 0, 0, false
}

// parseCodexApprovalDialog reads the live approval dialog at the end of the capture. The
// whole of it is Text. Partial is set when its first row cannot be told for certain, or
// when Codex left rows out.
func parseCodexApprovalDialog(pane string) (codexDialog, bool) {
	lines := strings.Split(strings.TrimRight(stripANSI(pane), "\n"), "\n")
	choices, first, last, ok := codexMenu(lines)
	if !ok {
		return codexDialog{}, false
	}
	selected := -1
	for i, c := range choices {
		if c.Selected {
			if selected >= 0 {
				return codexDialog{}, false
			}
			selected = i
		}
	}
	if selected < 0 {
		return codexDialog{}, false
	}
	// The uppermost candidate below the conversation is the start: a command can quote
	// a title, and starting at the quote would hide what is above it.
	start, titles, partial, region := -1, 0, false, first
	for ; region > 0 && !codexOutsideRow.MatchString(lines[region-1]); region-- {
		row := lines[region-1]
		if codexTitle.MatchString(row) {
			titles++
		}
		if codexPhrase.MatchString(row) {
			start = region - 1
		}
		partial = partial || codexElided.MatchString(row)
	}
	if start < 0 {
		// Only Codex's own refusal text says that this menu is an approval at all.
		if !strings.Contains(strings.ToLower(choices[len(choices)-1].Label), "tell codex") {
			return codexDialog{}, false
		}
		start, partial = region, true
	} else if titles != 1 || !codexTitle.MatchString(lines[start]) || slices.ContainsFunc(lines[start:first], codexFooter.MatchString) {
		start, partial = region, true
	}
	dialogText := strings.Join(lines[start:last+1], "\n")
	uncut := excerptLines(dialogText, 0)
	d := codexDialog{Text: uncut, ID: fmt.Sprintf("approval-%x", hashStr(uncut)), frame: promptFrame(dialogText), Choices: choices, SelectedAt: selected, Partial: partial}
	if partial {
		d.Text = excerptLines(dialogText, 24)
	}
	return d, true
}

// excerptLines drops blank rows and keeps the last maxLines of the others (0 = all).
func excerptLines(pane string, maxLines int) string {
	lines := cleanPaneLines(pane)
	if maxLines > 0 && len(lines) > maxLines {
		lines = lines[len(lines)-maxLines:]
	}
	return strings.Join(lines, "\n")
}

func codexApprovalTarget(dialog codexDialog, action string) (int, error) {
	var matches []int
	for i, choice := range dialog.Choices {
		label := strings.ToLower(choice.Label)
		matched := false
		switch action {
		case "approve-once":
			matched = (strings.Contains(label, "yes") || strings.Contains(label, "approve") || strings.Contains(label, "run")) &&
				!strings.Contains(label, "don't ask") && !strings.Contains(label, "prefix") && !strings.Contains(label, "session") && !strings.Contains(label, "remember")
		case "approve-prefix":
			matched = strings.Contains(label, "don't ask") || strings.Contains(label, "prefix") || strings.Contains(label, "remember")
		case "decline":
			matched = strings.HasPrefix(label, "no") || strings.Contains(label, "decline") || strings.Contains(label, "deny") || strings.Contains(label, "cancel")
		default:
			return -1, fmt.Errorf("unknown approval action")
		}
		if matched {
			matches = append(matches, i)
		}
	}
	if len(matches) != 1 {
		return -1, fmt.Errorf("live approval dialog does not unambiguously offer %s", action)
	}
	return matches[0], nil
}

func (s *server) moveDialogSelection(ctx context.Context, id string, from, to int) error {
	key := "Down"
	count := to - from
	if count < 0 {
		key, count = "Up", -count
	}
	for i := 0; i < count; i++ {
		if err := s.sendNamedKey(ctx, id, key); err != nil {
			return err
		}
	}
	return s.sendKeyEnter(ctx, id)
}
