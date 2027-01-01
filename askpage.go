package main

import (
	"fmt"
	"slices"
	"strings"
)

// Claude Code 2.1.358 writes a question into its transcript only after it was answered. What is on the
// screen is then all there is, and that is one page at a time. So the card shows that page; its answer
// is pressed and the menu goes on to the next page, which is the next card, until the review, which has
// the button that sends them all. Every key is checked against the screen as in the other walks.

func tabNames(tabs []askTab) string {
	var names []string
	for _, t := range tabs {
		names = append(names, t.Header)
	}
	return strings.Join(names, " · ")
}

// pageID stays the same over the pages and the review of one menu: one prompt, one notification.
// Which page it is, is in MenuState.
func pageID(ap askPane) string {
	return fmt.Sprintf("claude-pages-%x", hashStr(tabNames(ap.Tabs)))
}

// alone is the page without what stands around it: which tab shows is only a colour on the screen. The
// names of the tabs stay, so another menu is still another one.
func (ap askPane) alone() askPane {
	tab := askTab{Header: tabNames(ap.Tabs)}
	if !ap.Single {
		tab.Answered = slices.Contains(ap.Checked, true)
	}
	ap.Tabs = []askTab{tab}
	return ap
}

// pageInfo is the card of the page on the screen. info is what parseClaudeQuestion saw, to read only.
func pageInfo(info attentionInfo, ap askPane) attentionInfo {
	info.Actions, info.MenuState = []string{"dismiss"}, ap.state()
	q := info.Questions[0]
	n := len(ap.Options) - 1
	info.ID = pageID(ap)
	if ap.Single { // no check marks in it: a toggle is not another question
		info.ID = fmt.Sprintf("claude-question-%x", hashStr(tabNames(ap.Tabs)+"\n"+ap.Question+"\n"+strings.Join(ap.Options[:max(n, 0)], "\n")))
	}
	if ap.Editing || ap.Cursor < 0 || n < 1 || n+1 > 9 || len(q.Options) != n+1 || q.Question == "" {
		return info
	}
	q.ID, q.MultiSelect, q.Options = "q0", ap.MultiSelect, slices.Clone(q.Options[:n])
	for i := range q.Options {
		q.Options[i].Label = ap.Options[i] // without the check marks
	}
	// An own answer that stands there already reads like one more choice: then only the terminal knows.
	if ap.Options[n] != ap.placeholder() || !distinctOptionLabels(q.Options) || ap.MultiSelect && ap.Continue == "" {
		info.Questions = []attentionQuestion{q}
		return info
	}
	if !ap.Single {
		var tabs []string
		for _, t := range ap.Tabs {
			tabs = append(tabs, t.Header+map[bool]string{true: " ✔"}[t.Answered])
		}
		q.Header = strings.Join(tabs, " · ")
	}
	info.Questions, info.ReadOnly, info.Actions, info.page = []attentionQuestion{q}, false, []string{"answer", "dismiss"}, true
	return info
}

// pageWalk sets io for answering only this page, and gives it as a question of its own (answerAsk).
func (io *askIO) pageWalk(q attentionQuestion, pane string) pendingAsk {
	ap, _ := parseAskPane(pane)
	io.page, io.initialState = true, ap.alone().state()
	return pendingAsk{Questions: []askQuestion{{Header: tabNames(ap.Tabs), Question: q.Question, MultiSelect: q.MultiSelect, Options: q.Options}}}
}
