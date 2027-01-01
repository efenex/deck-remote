package main

import (
	"fmt"
	"regexp"
	"strings"
)

// Claude's AskUserQuestion menu ("card choice") is not a permission dialog: it
// has a ☐ header, the question, numbered options with indented descriptions and
// the footer "Enter to select · ↑/↓ to navigate · Esc to cancel". None of the
// permission markers appear in it, so isClaudePermissionPrompt never saw it and
// a session parked on one read as plainly idle (2026-10-21, ga-rdb).

var (
	claudeMenuFooter   = regexp.MustCompile(`(?i)(?:enter to select|enter to submit|enter to confirm|space to toggle).*esc to cancel`)
	claudeMenuHeader   = regexp.MustCompile(`^[\s│]*[☐☒✔]\s+(\S.*?)\s*$`)
	askHeadGap         = regexp.MustCompile(` {2,}`)
	askOnSend          = regexp.MustCompile(`(?m)^\s*❯\s+(?:Next|Submit)\s*$`)
	claudeMenuOption   = regexp.MustCompile(`^[\s│]*(?:❯\s*)?(\d+)\.\s+(\S.*?)\s*$`)
	claudeMenuRule     = regexp.MustCompile(`^[\s─━-]{6,}$`)
	claudeMenuSelected = regexp.MustCompile(`(?m)^[\s│]*❯\s*\d+\.`)
)

// claudeMenuTail is how many trailing non-blank lines are searched for the
// footer: the footer ends a live menu, with the background-task, shortcut and
// status rows Claude draws under it (cf. claudeDialogWindow).
const claudeMenuTail = 10

// claudeMenuMax bounds the walk up from the footer to the ☐ header.
const claudeMenuMax = 60

// parseAskHead reads the head line of the menu of Claude Code 2.1.353 and later: "  Ask · Colour"
// for one question, "  Ask  Colour ✔   Size   Submit" for tabs (2+ spaces between names, " ✔" =
// answered, Submit last and not a tab). tabs holds the lone question's header too, with single set.
func parseAskHead(line string) (tabs []askTab, single bool, ok bool) {
	t := strings.TrimSpace(line)
	if rest, found := strings.CutPrefix(t, "Ask · "); found {
		if name := strings.TrimSpace(rest); name != "" {
			return []askTab{{Header: name}}, true, true
		}
	}
	rest, found := strings.CutPrefix(t, "Ask")
	if !found {
		return nil, false, false
	}
	parts := askHeadGap.Split(rest, -1)
	if len(parts) < 3 || parts[0] != "" || parts[len(parts)-1] != "Submit" {
		return nil, false, false
	}
	for _, part := range parts[1 : len(parts)-1] {
		answered := strings.HasSuffix(part, " ✔")
		name := strings.TrimSpace(strings.TrimSuffix(part, " ✔"))
		if name == "" || strings.Contains(name, "✔") {
			return nil, false, false
		}
		tabs = append(tabs, askTab{Header: name, Answered: answered})
	}
	return tabs, false, true
}

// askPlainRow is a menu row without its cursor.
func askPlainRow(l string) string {
	return strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(l), "❯"))
}

// endsAskReview: the last two rows of the review of the 2.1.353 menu. A question always has the row for
// his own words after its options, so one that offers "Cancel" itself does not end like this.
func endsAskReview(rows []string) bool {
	n := len(rows)
	return n >= 2 && askPlainRow(rows[n-2]) == "1. Submit answers" && askPlainRow(rows[n-1]) == "2. Cancel"
}

// parseClaudeQuestion returns the live AskUserQuestion menu at the bottom of the
// pane, if any. Permission dialogs are not menus (checked first by the caller).
func parseClaudeQuestion(pane string) (attentionQuestion, string, bool) {
	var lines []string
	for _, l := range strings.Split(strings.TrimRight(stripANSI(pane), "\n"), "\n") {
		if strings.TrimSpace(l) != "" {
			lines = append(lines, strings.TrimRight(l, " "))
		}
	}
	foot := -1
	for i := len(lines) - 1; i >= 0 && i >= len(lines)-claudeMenuTail; i-- {
		if claudeMenuFooter.MatchString(lines[i]) {
			foot = i
			break
		}
	}
	if foot < 0 || menuExitVisible(strings.Join(lines[foot+1:], "\n")) {
		return attentionQuestion{}, "", false
	}
	head, headV2 := -1, false
	for i := foot; i >= 0 && i > foot-claudeMenuMax; i-- {
		if _, _, ok := parseAskHead(lines[i]); ok {
			head, headV2 = i, true
			break
		}
		if claudeMenuHeader.MatchString(lines[i]) || askTabRow.MatchString(lines[i]) {
			head = i
			break
		}
	}
	if head < 0 {
		return attentionQuestion{}, "", false
	}
	block := lines[head:foot]
	if headV2 && endsAskReview(block) { // not a question with two options
		return attentionQuestion{}, "", false
	}
	if rows := strings.Join(block, "\n"); !claudeMenuSelected.MatchString(rows) && !(headV2 && askOnSend.MatchString(rows)) {
		return attentionQuestion{}, "", false
	}
	// A tabbed multi-question menu starts with the "← ☐ A ☐ B ✔ Submit →" row instead of a
	// "☐ header" line; the pane shows one page of it, so the header is only "Question".
	q := attentionQuestion{Header: "Question", ID: "claude-menu"}
	if tabs, single, ok := parseAskHead(lines[head]); ok && single {
		q.Header = tabs[0].Header
	} else if m := claudeMenuHeader.FindStringSubmatch(lines[head]); m != nil {
		q.Header = m[1]
	}
	var text []string
	for _, l := range block[1:] {
		if claudeMenuRule.MatchString(l) {
			continue
		}
		if m := claudeMenuOption.FindStringSubmatch(l); m != nil {
			q.Options = append(q.Options, attentionOption{Label: m[2]})
			continue
		}
		clean := strings.TrimSpace(strings.Trim(strings.TrimSpace(l), "│"))
		switch {
		case clean == "":
		case len(q.Options) == 0:
			text = append(text, clean)
		default: // indented description of the option above
			last := &q.Options[len(q.Options)-1]
			if last.Description != "" {
				last.Description += " "
			}
			last.Description += clean
		}
	}
	q.Question = strings.Join(text, " ")
	if len(q.Options) < 2 {
		return attentionQuestion{}, "", false
	}
	return q, strings.Join(block, "\n"), true
}

func isClaudeQuestionMenu(pane string) bool {
	_, _, ok := parseClaudeQuestion(pane)
	return ok
}

// Pane-only fallback. A single-select page with contiguous numbered rows and
// the two known terminal controls needs no transcript to bind it to a live tap.
// Unknown formats are never guessed at; offer Esc only for a verified page.
func claudeQuestionInfo(pane string) (attentionInfo, bool) {
	q, text, ok := parseClaudeQuestion(pane)
	if !ok {
		return attentionInfo{}, false
	}
	key := q.Header + "\n" + q.Question
	for _, o := range q.Options {
		key += "\n" + o.Label + "\n" + o.Description
	}
	info := attentionInfo{Pending: true, Kind: "question", ID: fmt.Sprintf("claude-question-%x", hashStr(key)),
		Text: text, Questions: []attentionQuestion{q}, ReadOnly: true}
	ap, ok := parseAskPane(pane)
	if ok && ap.V2 && (!ap.Single || ap.MultiSelect) {
		return pageInfo(info, ap), true
	}
	if !ok || ap.Review || ap.Cursor < 0 {
		return info, true
	}
	info.Actions, info.MenuState = []string{"dismiss"}, ap.state()
	// The TUI's own rows after the options: "Type something." and "Chat about this"; the 2.1.353 menu
	// has only the text row.
	extra := 2
	if ap.V2 {
		extra = 1
	}
	n := len(ap.Options) - extra
	if !ap.Single || ap.MultiSelect || ap.Editing || n < 1 || n+1 > 9 || len(q.Options) != n+extra ||
		ap.Options[n] != ap.placeholder() || (extra == 2 && ap.Options[n+1] != "Chat about this") || q.Question == "" || !distinctOptionLabels(q.Options[:n]) {
		return info, true
	}
	q.ID, q.Options = "q0", q.Options[:n]
	info.Questions[0], info.ReadOnly, info.Actions = q, false, []string{"answer", "dismiss"}
	return info, true
}

// unknownMenuReason is what the phone says of a menu in a form that is not known here.
const unknownMenuReason = "deck-remote does not know this form of Claude's menu, so it sends no keys. Answer it in the terminal."

// unknownMenuInfo says that Claude waits at a menu which nothing here can read: to look at only, without
// an action, so without a key. Silence is worse: for two weeks no question reached the phone. The list
// with its cursor and the "esc to cancel" under it have to be the live end of the screen; when the
// transcript has the question, one of the two is enough.
func unknownMenuInfo(pane string, ask pendingAsk, have bool) attentionInfo {
	lines := cleanPaneLines(pane)
	row, foot := -1, -1
	for i := len(lines) - 1; i >= max(0, len(lines)-claudeMenuMax); i-- {
		if low := strings.ToLower(lines[i]); foot < 0 && strings.Contains(low, "esc to cancel") && liveMenuTail(lines[i+1:]) {
			if !have && strings.Contains(low, "enter to save") {
				break // a setting that somebody opened at the terminal (/model), not a question
			}
			foot = i
		}
		if claudeMenuSelected.MatchString(lines[i]) {
			row = i
			break
		}
	}
	if len(lines) == 0 || row < 0 && foot < 0 || !have && (row < 0 || foot < 0) || menuWorks(lines) {
		return attentionInfo{}
	}
	info := attentionInfo{Pending: true, Kind: "question", ReadOnly: true, ReadOnlyReason: unknownMenuReason, unread: true}
	if have {
		info.ID = "claude-askq-" + ask.ToolUseID
		for i, q := range ask.Questions {
			info.Questions = append(info.Questions, attentionQuestion{Header: q.Header, ID: fmt.Sprintf("q%d", i), Question: q.Question, Options: q.Options, MultiSelect: q.MultiSelect})
			info.Text += q.Header + ": " + q.Question + "\n"
		}
		info.Text = strings.TrimSpace(info.Text)
		return info
	}
	head := foot
	for head > 0 && head > foot-claudeMenuMax && !composerRule.MatchString(lines[head-1]) {
		head--
	}
	q := attentionQuestion{Header: "Claude waits for a choice", ID: "q0"}
	var text []string
	for _, l := range lines[head:foot] {
		if m := claudeMenuOption.FindStringSubmatch(l); m != nil {
			q.Options = append(q.Options, attentionOption{Label: m[2]})
		} else if clean := strings.Trim(l, " │╌─"); clean != "" && len(q.Options) == 0 {
			text = append(text, clean)
		}
	}
	q.Question = strings.Join(text, " ")
	info.Questions, info.Text = []attentionQuestion{q}, q.Question
	info.ID = fmt.Sprintf("claude-unknown-%x", hashStr(promptFrame(strings.Join(lines[head:foot], "\n"))))
	return info
}

// menuWorks: Claude is at work, so a list above that is not what it waits for.
func menuWorks(lines []string) bool {
	for _, l := range lines[max(0, len(lines)-liveTailLines):] {
		if spinnerLineRe.MatchString(l) || strings.Contains(strings.ToLower(l), "esc to interrupt") {
			return true
		}
	}
	return false
}
