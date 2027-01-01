package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// The AskUserQuestion menu of Claude Code 2.1.353 and later. It has no boxes, no arrows around the tabs,
// other footers and another review, so the phone showed none of these questions. The askm-*.txt files are
// real screens of 2.1.358 (testdata/claude/askq-multi-semantics.md); the simulator does what those showed.

func (s *askSim) renderV2() string {
	rule := strings.Repeat("─", 60) + "\n"
	if s.gone() {
		return "⏺ earlier output\n" + rule + "❯ \n" + rule + "  ⏵⏵ auto mode on (shift+tab to cycle)\n"
	}
	var b strings.Builder
	b.WriteString("⏺ earlier output\n" + rule)
	if s.single {
		b.WriteString("  Ask · " + s.ask.Questions[0].Header + "\n\n")
	} else {
		b.WriteString("  Ask ")
		for i, q := range s.ask.Questions {
			b.WriteString(" " + q.Header + " ")
			if s.answers[i] != "" {
				b.WriteString("✔ ")
			}
			b.WriteString(" ")
		}
		b.WriteString(" Submit\n\n")
	}
	tabs := "←/→ to switch · "
	if s.single {
		tabs = ""
	}
	if s.focus == len(s.ask.Questions) {
		for i, q := range s.ask.Questions {
			ans := s.answers[i]
			if o, ok := s.review[i]; ok {
				ans = o
			}
			if ans == "" {
				ans = "Not answered"
			}
			fmt.Fprintf(&b, "  %-14s %s\n", q.Header+":", ans)
		}
		return b.String() + "\n  ❯ 1. Submit answers\n    2. Cancel\n\n  ↑/↓ to navigate · ←/→ to switch · enter to select · esc to cancel\n"
	}
	q := s.ask.Questions[s.focus]
	b.WriteString("  " + q.Question + "\n")
	row := func(i int, label string) {
		cur := "  "
		if i == s.cursor {
			cur = "❯ "
		}
		if q.MultiSelect {
			label = s.multiBox(i+1) + label
		}
		fmt.Fprintf(&b, "  %s%d. %s\n", cur, i+1, label)
	}
	for i, o := range q.Options {
		mark := ""
		if !q.MultiSelect && s.answers[s.focus] == o.Label {
			mark = " ✔"
		}
		row(i, o.Label+mark)
		b.WriteString("       " + o.Description + "\n")
	}
	free, mark := s.freeText[s.focus], ""
	if s.editing {
		free = s.typed
	}
	if !q.MultiSelect && s.freeText[s.focus] != "" && s.answers[s.focus] == s.freeText[s.focus] {
		mark = " ✔"
		if s.editing {
			mark = "  ✔" // one cell for the text cursor
		}
	}
	if free == "" {
		free = "Type something else"
	}
	row(len(q.Options), free+mark)
	edit := ""
	if s.editing {
		edit, tabs = "ctrl+g to edit in nano · ", ""
	}
	keys := "enter to select · "
	if q.MultiSelect {
		label, cur := "Next", "  "
		if s.focus == len(s.ask.Questions)-1 {
			label = "Submit"
		}
		keys = "space to toggle · "
		if s.cursor == len(q.Options)+1 {
			cur, keys, tabs = "❯ ", "enter to confirm · ", ""
		} else if s.editing {
			keys = "enter to confirm · "
		}
		fmt.Fprintf(&b, "  %s   %s\n", cur, label)
	} else if s.editing {
		keys = "enter to submit · "
	}
	return b.String() + "\n  ↑/↓ to navigate · " + tabs + keys + edit + "esc to cancel\n"
}

// colourSize is the ask of the askm-tabs, askm-single and askm-typed screens.
func colourSize(n int) pendingAsk {
	o := func(l, d string) attentionOption { return attentionOption{Label: l, Description: d} }
	return pendingAsk{ToolUseID: "toolu_v2", Questions: []askQuestion{
		{Header: "Colour", Question: "Which colour do you want?", Options: []attentionOption{o("Red", "A warm, bold red."), o("Blue", "A cool, calm blue.")}},
		{Header: "Size", Question: "Which size do you want?", Options: []attentionOption{o("Small", "The compact size."), o("Large", "The bigger size.")}},
	}[:n]}
}

func extras(n int) pendingAsk {
	o := func(l, d string) attentionOption { return attentionOption{Label: l, Description: d} }
	return pendingAsk{ToolUseID: "toolu_v2m", Questions: []askQuestion{
		{Header: "Extras", Question: "Pick several?", MultiSelect: true, Options: []attentionOption{o("One", "First option"), o("Two", "Second option"), o("Three", "Third option")}},
		colourSize(2).Questions[1],
	}[:n]}
}

func TestMenuV2Screens(t *testing.T) {
	long := pendingAsk{ToolUseID: "toolu_v2w", Questions: []askQuestion{
		{Header: "Folder", Question: "This question is long on purpose so that it does not fit on one line of a narrow screen, which of the two folders goes first?",
			Options: []attentionOption{{Label: "The old folder with the pictures of the summer before last (Recommended)"}, {Label: "The new one"}}},
		colourSize(2).Questions[1]}}
	for _, c := range []struct {
		file            string
		ask             pendingAsk
		focus, cursor   int
		answered        string // per tab
		options, checks string
		editing, onNext bool
		answers         string
	}{
		{"tabs", colourSize(2), 0, 0, "--", "Red|Blue|Type something else", "", false, false, ""},
		{"tabs-digit", colourSize(2), 1, 0, "x-", "Small|Large|Type something else", "", false, false, ""},
		{"tabs-editing-empty", colourSize(2), 1, 2, "x-", "Small|Large|Type something else", "", true, false, ""},
		{"tabs-editing", colourSize(2), 1, 2, "x-", "Small|Large|my own size", "", true, false, ""},
		{"tabs-typed", colourSize(2), 1, 0, "xx", "Small|Large|my own size", "", false, false, ""},
		{"typed-focused", extras(2), 1, 2, "-x", "Small|Large|mid", "", true, false, ""},
		{"tabs-review", colourSize(2), 2, -1, "xx", "", "", false, false, "Blue|my own size"},
		{"tabs-review-empty", colourSize(2), 2, -1, "--", "", "", false, false, "Not answered|Not answered"},
		{"single", colourSize(1), 0, 0, "-", "Red|Blue|Type something else", "", false, false, ""},
		{"single-editing", colourSize(1), 0, 2, "-", "Red|Blue|my own", "", true, false, ""},
		{"multi", extras(2), 0, 0, "--", "One|Two|Three|Type something else", "----", false, false, ""},
		{"multi-digit", extras(2), 0, 0, "x-", "One|Two|Three|Type something else", "x-x-", false, false, ""},
		{"multi-other-editing", extras(2), 0, 3, "x-", "One|Two|Three|extra words", "x-xx", true, false, ""},
		{"multi-other", extras(2), 0, 2, "x-", "One|Two|Three|extra words", "x-xx", false, false, ""},
		{"multi-review", extras(2), 2, -1, "xx", "", "", false, false, "One, Three, extra words|Large"},
		{"lone", extras(1), 0, 0, "-", "One|Two|Three|Type something else", "----", false, false, ""},
		{"lone-digit", extras(1), 0, 0, "-", "One|Two|Three|Type something else", "-x--", false, false, ""},
		{"lone-submit", extras(1), 0, 4, "-", "One|Two|Three|Type something else", "-x--", false, true, ""},
		{"wrap", long, 0, 0, "--", "", "", false, false, ""},
		{"wrap-review", long, 2, -1, "xx", "", "", false, false, "The old folder with the pictures of the summer before last (Recommended)|Large"},
	} {
		t.Run(c.file, func(t *testing.T) {
			pane := "⏺ earlier output\n\n" + claudeFixture(t, "askm-"+c.file+".txt")
			ap, ok := parseAskPane(pane)
			if !ok {
				t.Fatal("no menu seen")
			}
			marks := func(bs []bool) (out string) {
				for _, b := range bs {
					out += map[bool]string{true: "x", false: "-"}[b]
				}
				return
			}
			var tabs []bool
			for _, tab := range ap.Tabs {
				tabs = append(tabs, tab.Answered)
			}
			if !ap.headersMatch(c.ask) || ap.focus(c.ask) != c.focus || marks(tabs) != c.answered || ap.Single != (len(c.ask.Questions) == 1) {
				t.Errorf("tabs %+v single %v focus %d, want focus %d answered %s", ap.Tabs, ap.Single, ap.focus(c.ask), c.focus, c.answered)
			}
			if ap.Cursor != c.cursor || ap.Editing != c.editing || ap.ContinueFocused != c.onNext || marks(ap.Checked) != c.checks || strings.Join(ap.Answers, "|") != c.answers || ap.Review != (c.answers != "") {
				t.Errorf("screen %+v", ap)
			}
			if c.options != "" && strings.Join(ap.Options, "|") != c.options {
				t.Errorf("rows %q", ap.Options)
			}
			if !ap.Review && !strings.HasPrefix(c.file, "wrap") && !ap.optionsMatch(c.ask.Questions[c.focus]) {
				t.Errorf("rows are not those of the question: %q", ap.Options)
			}
			if _, ok := parseAskPane(pane + "\n" + idlePrompt); ok {
				t.Error("a menu above an idle prompt reads as live")
			}
			// The phone gets a card, from the transcript and the screen together.
			info, ok := askMenuInfo(pane, c.ask)
			if !ok || !info.Pending || info.Kind != "question" || info.ID != "claude-askq-"+c.ask.ToolUseID {
				t.Fatalf("card %+v %v", info, ok)
			}
			want := "answer,dismiss"
			if ap.Review {
				want = "submit,dismiss"
				if strings.Contains(c.answers, "Not answered") {
					want = "dismiss"
				}
			}
			if got := strings.Join(info.Actions, ","); got != want {
				t.Errorf("actions %s, want %s", got, want)
			}
		})
	}
}

// Without a transcript: the screen alone. A review is never taken for a question with two answers.
func TestMenuV2FromTheScreenAlone(t *testing.T) {
	see := func(file string) attentionInfo {
		info, err := claudeAdapter{}.Attention(context.Background(), sessionInfo{}, claudeFixture(t, file), true)
		if err != nil {
			t.Fatal(err)
		}
		return info
	}
	one := see("askm-single.txt")
	if !one.Pending || one.ReadOnly || strings.Join(one.Actions, ",") != "answer,dismiss" || len(one.Questions) != 1 {
		t.Fatalf("single: %+v", one)
	}
	if q := one.Questions[0]; q.Header != "Colour" || q.Question != "Which colour do you want?" || len(q.Options) != 2 || q.Options[1].Label != "Blue" || q.Options[1].Description != "A cool, calm blue." {
		t.Errorf("question %+v", q)
	}
	// Of tabs the page that shows can be answered; the review has the same card, so it is one prompt.
	tabs, later, review := see("askm-tabs.txt"), see("askm-tabs-digit.txt"), see("askm-tabs-review.txt")
	if tabs.ReadOnly || strings.Join(tabs.Actions, ",") != "answer,dismiss" || tabs.Questions[0].Header != "Colour · Size" || tabs.Questions[0].Question != "Which colour do you want?" || len(tabs.Questions[0].Options) != 2 {
		t.Errorf("tabs: %+v", tabs)
	}
	if later.Questions[0].Header != "Colour ✔ · Size" || later.Questions[0].Options[1].Label != "Large" {
		t.Errorf("next page: %+v", later)
	}
	if tabs.ID != later.ID || tabs.ID != review.ID || tabs.frame != later.frame || tabs.frame != review.frame || tabs.MenuState == later.MenuState {
		t.Errorf("one menu, more prompts: %+v %+v %+v", tabs, later, review)
	}
	lone := see("askm-lone-digit.txt")
	if lone.ReadOnly || !lone.Questions[0].MultiSelect || len(lone.Questions[0].Options) != 3 || lone.Questions[0].Options[1].Label != "Two" || lone.ID != see("askm-lone.txt").ID {
		t.Errorf("lone: %+v", lone)
	}
	// Somebody is typing at the laptop, or typed an answer there: only to look at.
	for _, f := range []string{"askm-single-editing.txt", "askm-tabs-editing.txt", "askm-multi-other.txt", "askm-lone-submit.txt"} {
		if i := see(f); !i.Pending || (i.ReadOnly != (f != "askm-lone-submit.txt")) {
			t.Errorf("%s: %+v", f, i)
		}
	}
	for file, want := range map[string]string{"askm-tabs-review.txt": "submit,dismiss", "askm-tabs-review-empty.txt": "dismiss"} {
		r := see(file)
		if !r.Pending || strings.Join(r.Actions, ",") != want || len(r.Questions) != 0 || !strings.Contains(r.Text, "Colour:") || strings.Contains(r.Text, "Cancel") {
			t.Errorf("%s: %+v", file, r)
		}
		if isClaudeQuestionMenu(claudeFixture(t, file)) {
			t.Errorf("%s reads as a question", file)
		}
	}
	if closed := see("askm-submitted.txt"); closed.Pending {
		t.Errorf("closed: %+v", closed)
	}
	if isClaudePermissionPrompt(claudeFixture(t, "askm-single.txt")) {
		t.Error("reads as a permission")
	}
	// The cursor and the footer are not the question: no new card, no new notification.
	moved := strings.NewReplacer("❯ 1. Red", "  1. Red", "  2. Blue", "❯ 2. Blue").Replace(claudeFixture(t, "askm-single.txt"))
	if again, _ := claudeQuestionInfo(moved); again.ID != one.ID {
		t.Error("a moved cursor makes another request")
	}
	for _, text := range []string{"  Ask · Colour\n\n  Which colour?\n  1. Red\n  2. Blue\n" + idlePrompt, "Ask  the team   and   Submit\n1. a\n2. b\n"} {
		if _, ok := parseAskPane(text); ok || isClaudeQuestionMenu(text) {
			t.Errorf("plain text reads as a menu: %q", text)
		}
	}
	// A list that is not what we know stays a list to look at.
	odd := strings.Replace(claudeFixture(t, "askm-single.txt"), "Type something else", "Something unknown", 1)
	if info, _ := claudeQuestionInfo(odd); !info.ReadOnly {
		t.Error("guessed at an unknown last row")
	}
}

// A question may offer Cancel itself, and an answer may go on with a word that is the next tab's name.
func TestMenuV2LookAlikes(t *testing.T) {
	o := func(l string) attentionOption { return attentionOption{Label: l, Description: "what it does"} }
	ask := pendingAsk{ToolUseID: "toolu_c", Questions: []askQuestion{
		{Header: "Next", Question: "What now?", Options: []attentionOption{o("Submit answers"), o("Cancel")}},
		{Header: "Size", Question: "Which size?", Options: []attentionOption{o("Small"), o("Large")}}}}
	askSimV2 = true
	defer func() { askSimV2 = false }()
	for n := 1; n <= 2; n++ {
		part := pendingAsk{ToolUseID: ask.ToolUseID, Questions: ask.Questions[:n]}
		s := newAskSim(part)
		info, ok := askMenuInfo(s.render(), part)
		if ap, _ := parseAskPane(s.render()); !ok || ap.Review || len(ap.Options) != 3 || strings.Join(info.Actions, ",") != "answer,dismiss" || !isClaudeQuestionMenu(s.render()) {
			t.Errorf("%d question(s): %+v %+v", n, ap, info)
		}
		picks := []askPick{{Option: 2}, {Option: 1}}[:n]
		if done, cleared, err := answerAsk(context.Background(), s.io(), part, picks); err != nil || done != n || !cleared || s.answers[0] != "Cancel" {
			t.Errorf("%d question(s): done=%d cleared=%v err=%v %q", n, done, cleared, err, s.answers)
		}
	}
	review := func(lines string) string {
		return "────────────\n  Ask  Next ✔   Size ✔   Submit\n\n" + lines + "\n  ❯ 1. Submit answers\n    2. Cancel\n\n  ↑/↓ to navigate · enter to select · esc to cancel\n"
	}
	ap, ok := parseAskPane(review("  Next:  a long answer that goes on with\n         Size: as large as it gets\n  Size:  Small\n"))
	if !ok || strings.Join(ap.Answers, "|") != "a long answer that goes on with Size: as large as it gets|Small" {
		t.Errorf("review %+v %v", ap, ok)
	}
	// A review that is not whole, or has something else in it, is not one to submit.
	for _, bad := range []string{"  Next:  a\n", "  Size:  Small\n  Next:  a\n", "  Next:  a\n  Size:  Small\nmore\n", "  Next:\n  Size:  Small\n", ""} {
		if ap, ok := parseAskPane(review(bad)); ok {
			t.Errorf("%q reads as %+v", bad, ap)
		}
		if info, _ := (claudeAdapter{}).Attention(context.Background(), sessionInfo{}, review(bad), true); slices.Contains(info.Actions, "submit") || slices.Contains(info.Actions, "answer") {
			t.Errorf("%q offers %v", bad, info.Actions)
		}
	}
}

func TestMenuV2Closes(t *testing.T) {
	if !menuExitVisible(claudeFixture(t, "askm-submitted.txt")) {
		t.Error("the prompt is back: closed")
	}
	for _, f := range []string{"tabs", "tabs-editing", "tabs-review", "single", "single-editing", "multi", "multi-other-editing", "lone", "lone-submit"} {
		if menuExitVisible(claudeFixture(t, "askm-"+f+".txt")) {
			t.Errorf("%s reads as closed", f)
		}
	}
}

// Every walk of the older menu, key for key, on this one.
func TestMenuV2Walks(t *testing.T) {
	askSimV2 = true
	defer func() { askSimV2 = false }()
	for name, walk := range map[string]func(*testing.T){
		"parse": TestSimRendersParsable, "keys": TestAnswersMapToExactKeys, "another tab": TestAnswerFromAnotherTab,
		"changed": TestChangedMenuRefused, "review differs": TestReviewMismatchDoesNotSubmit, "text over text": TestFreeTextOverPriorText,
		"text of signs": TestFreeTextNeedsLettersOrDigits, "slow host": TestSlowHostFourTabsCompletes, "cut off": TestCutOffWalkIsFinishedOnRetry,
		"from the review": TestRetryFromReviewOnlySubmits, "other answers": TestRetryWithDifferentEarlierAnswersDoesNotSubmit,
		"identity": TestResumeKeepsDialogIdentity, "confirmation": TestAskSubmissionConfirmation, "review submit": TestReviewSubmitIsBoundToVisibleAnswers,
	} {
		t.Run(name, walk)
	}
}

func TestMenuV2MultiSelect(t *testing.T) {
	askSimV2 = true
	defer func() { askSimV2 = false }()
	lone, mixed := extras(1), extras(2)
	for _, c := range []struct {
		name  string
		ask   pendingAsk
		picks []askPick
		prior func(s *askSim)
		want  string
	}{
		{"lone, one", lone, []askPick{{Options: []int{1}}}, nil, "text:1|key:Right|enter"},
		{"lone, several", lone, []askPick{{Options: []int{1, 3}}}, nil, "text:1|text:3|key:Right|enter"},
		{"lone, own words", lone, []askPick{{Options: []int{2}, Text: "custom"}}, nil, "text:2|key:Down|key:Down|key:Down|text:custom|key:Up|key:Right|enter"},
		{"lone, others were checked", lone, []askPick{{Options: []int{1, 3}}}, func(s *askSim) { s.toggleMulti(3); s.toggleMulti(2) }, "text:1|text:2|key:Right|enter"},
		{"lone, already right", lone, []askPick{{Options: []int{2}}}, func(s *askSim) { s.toggleMulti(2) }, "key:Right|enter"},
		{"with a second question", mixed, []askPick{{Options: []int{1, 3}, Text: "extra words"}, {Option: 2}}, nil, "text:1|text:3|key:Down|key:Down|key:Down|text:extra words|key:Up|key:Right|text:2|text:1"},
		{"other words than before", mixed, []askPick{{Text: "new"}, {Text: "mid"}}, func(s *askSim) { s.freeText[0] = "old"; s.toggleMulti(4) },
			"key:Down|key:Down|key:Down|key:BSpace|key:BSpace|key:BSpace|text:new|key:Up|key:Right|text:3|text:mid|enter|text:1"},
	} {
		t.Run(c.name, func(t *testing.T) {
			s := newAskSim(c.ask)
			if c.prior != nil {
				c.prior(s)
			}
			done, cleared, err := answerAsk(context.Background(), s.io(), c.ask, c.picks)
			if err != nil || !cleared || done != len(c.ask.Questions) || strings.Join(s.keys, "|") != c.want {
				t.Fatalf("done=%d cleared=%v err=%v\nkeys %s\nwant %s", done, cleared, err, strings.Join(s.keys, "|"), c.want)
			}
		})
	}
	// Enter on the Submit row sends at once, without a review: what is checked is compared just before it.
	for name, c := range map[string]struct {
		at   string // the keys sent when somebody at the laptop changes the menu
		want []string
	}{
		"before the first key": {"", nil},
		"between two keys":     {"text:1", []string{"text:1"}},
		"on the Submit row":    {"text:1|text:3|key:Right", []string{"text:1", "text:3", "key:Right"}},
	} {
		t.Run("lone, changed "+name, func(t *testing.T) {
			s := newAskSim(lone)
			reads := 0
			s.paneHook = func(s *askSim, _ int) {
				if strings.Join(s.keys, "|") == c.at {
					if reads++; reads == 2 {
						s.toggleMulti(2)
					}
				}
			}
			_, cleared, err := answerAsk(context.Background(), s.io(), lone, []askPick{{Options: []int{1, 3}}})
			if !errors.Is(err, errAskChanged) || cleared || s.gone() || slices.Contains(s.keys, "enter") || strings.Join(s.keys, "|") != strings.Join(c.want, "|") {
				t.Errorf("err=%v cleared=%v keys=%v", err, cleared, s.keys)
			}
		})
	}
}

// The whole way over the server: a card on the phone, and the key that answers it.
func TestMenuV2ThroughTheAdapter(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	menu := filepath.Join(dir, "pane")
	t.Setenv("FAKE_ADECK_PANE", menu)
	t.Setenv("CLAUDE_CONFIG_DIR", dir)
	bin, log := fakeAdeckBinary(t)
	s := testServer(t, config{bin: bin, tmuxBin: "/nonexistent", homeDir: t.TempDir()})
	se := sessionInfo{ID: "m1", Title: "menu", Tool: "claude", Path: "/work/proj", ClaudeSessionID: "cid-1"}
	s.lists.m["default"] = listCacheEntry{sessions: []sessionInfo{se}, at: time.Now().Add(time.Hour)}
	questions, _ := json.Marshal(colourSize(2).Questions)
	mustMkdir(t, filepath.Join(dir, "projects", "-work-proj"))
	mustWrite(t, filepath.Join(dir, "projects", "-work-proj", "cid-1.jsonl"),
		`{"type":"assistant","message":{"content":[{"type":"tool_use","id":"toolu_v2","name":"AskUserQuestion","input":{"questions":`+string(questions)+`}}]}}`+"\n")
	a := claudeAdapter{s}
	pane := claudeFixture(t, "askm-tabs-review.txt")
	mustWrite(t, menu, pane)
	info, _ := a.Attention(ctx, se, pane, true)
	if info.ID != "claude-askq-toolu_v2" || strings.Join(info.Actions, ",") != "submit,dismiss" || info.frame == "" {
		t.Fatalf("review card %+v", info)
	}
	res, err := a.RespondAttention(ctx, se, attentionResponseRequest{AttentionID: info.ID, Action: "submit", MenuState: info.MenuState})
	if err != nil || !res.Cleared || strings.TrimSpace(mustRead(t, log)) == "" || !strings.Contains(mustRead(t, log), "--text 1") {
		t.Fatalf("submit %+v %v keys %q", res, err, mustRead(t, log))
	}
	// Two screens of one menu are one prompt; the two menus are not.
	same := func(a, b string) bool {
		return questionFrame(claudeFixture(t, "askm-"+a+".txt")) == questionFrame(claudeFixture(t, "askm-"+b+".txt"))
	}
	if same("single", "lone") || same("tabs", "multi") {
		t.Error("two questions share one frame")
	}
	moved := strings.NewReplacer("❯ 1. Red", "  1. Red", "  2. Blue", "❯ 2. Blue").Replace(claudeFixture(t, "askm-single.txt"))
	if questionFrame(moved) != questionFrame("⏺ other output above it\n"+claudeFixture(t, "askm-single.txt")) {
		t.Error("the cursor or the text above changes the frame")
	}
}
