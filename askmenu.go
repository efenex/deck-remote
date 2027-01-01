package main

// Claude's tabbed multi-question AskUserQuestion menu (2026-10-21, ga-rdb2 sat on one for hours
// with no card). The TUI draws ONE question at a time under a tab row
//
//	←  ☐ Leaf rule  ☐ ESO comment  ☐ Other gates  ✔ Submit  →
//
// so the pane alone cannot yield "one section per question". The card therefore comes from the
// transcript (the pending AskUserQuestion tool_use: every question, option and description, and
// an id that stays put while the operator flips tabs) and the pane supplies liveness, the focused
// tab and per-key verification. Key semantics, verified against a throwaway claude session:
//
//   - a digit on a question page selects that option and advances to the next tab (☐ → ☒);
//   - the row after the options ("Type something.") takes the digit len(options)+1; the cursor
//     then sits in an inline text field (footer gains "ctrl+g to edit in Vim"): type, Enter;
//   - after the last question the Submit tab shows "Review your answers" with a "→ answer" line
//     per question and "1. Submit answers / 2. Cancel": "1" submits;
//   - Left/Right/Tab move between tabs, without wrapping at either end.
//
// A single-question single-select menu (rb-forks F12) has no tab row and no review screen: a header line
// "☐ Header", the question, the numbered rows and the footer. Verified on a throwaway session: a digit
// selects AND submits at once; the row after the options takes len(options)+1, then the text, then Enter.
// Multi-select semantics and captured transitions: testdata/claude/askq-multi-semantics.md.
//
// Nothing is typed unless the live pane still matches the transcript question for question, and
// the review screen must show exactly the answers about to be submitted.

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode"
)

// --- transcript side ---------------------------------------------------------------------------

type askQuestion struct {
	Header      string            `json:"header"`
	Question    string            `json:"question"`
	MultiSelect bool              `json:"multiSelect"`
	Options     []attentionOption `json:"options"`
}

// pendingAsk is an AskUserQuestion tool_use the transcript has no tool_result for yet.
type pendingAsk struct {
	ToolUseID  string
	Questions  []askQuestion
	transcript string
	offset     int64 // end of the transcript when this request was pending
}

// askTailBytes bounds how much of the transcript tail is read: a pending question is the last
// substantive record, only metadata lines follow it.
const askTailBytes = 2 << 20

type askCacheEntry struct {
	answered []string
	size     int64
	mtime    time.Time
	ask      pendingAsk
	ok       bool
}

var askCache = struct {
	mu sync.Mutex
	m  map[string]askCacheEntry
}{m: map[string]askCacheEntry{}}

// pendingAskFromTranscript returns the unanswered AskUserQuestion at the end of a Claude
// transcript. Cached by size+mtime, so a sweep over an unchanged file costs one stat.
func pendingAskFromTranscript(path string) (pendingAsk, bool) {
	ask, ok, _ := askEvidence(path)
	return ask, ok
}

func askEvidence(path string) (pendingAsk, bool, []string) {
	st, err := os.Stat(path)
	if err != nil {
		return pendingAsk{}, false, nil
	}
	askCache.mu.Lock()
	e, hit := askCache.m[path]
	askCache.mu.Unlock()
	if hit && e.size == st.Size() && e.mtime.Equal(st.ModTime()) {
		return e.ask, e.ok, e.answered
	}
	ask, ok, answered := scanPendingAsk(path, st.Size())
	if ok {
		ask.transcript, ask.offset = path, st.Size()
	}
	askCache.mu.Lock()
	if len(askCache.m) > 64 {
		askCache.m = map[string]askCacheEntry{}
	}
	askCache.m[path] = askCacheEntry{size: st.Size(), mtime: st.ModTime(), ask: ask, ok: ok, answered: answered}
	askCache.mu.Unlock()
	return ask, ok, answered
}

type askRecord struct {
	Type        string `json:"type"`
	IsSidechain bool   `json:"isSidechain"`
	Message     struct {
		Content json.RawMessage `json:"content"`
	} `json:"message"`
}

type askBlock struct {
	Type      string `json:"type"`
	ID        string `json:"id"`
	Name      string `json:"name"`
	ToolUseID string `json:"tool_use_id"`
	Input     struct {
		Questions []askQuestion `json:"questions"`
	} `json:"input"`
}

func scanPendingAsk(path string, size int64) (pendingAsk, bool, []string) {
	var answered []string
	f, err := os.Open(path)
	if err != nil {
		return pendingAsk{}, false, nil
	}
	defer f.Close()
	skipFirst := false
	if size > askTailBytes {
		if _, err := f.Seek(size-askTailBytes, io.SeekStart); err != nil {
			return pendingAsk{}, false, nil
		}
		skipFirst = true // starts mid-line
	}
	rd := bufio.NewReaderSize(f, 1<<20)
	var cur pendingAsk
	have := false
	for {
		line, err := rd.ReadString('\n')
		if skipFirst {
			skipFirst = false
		} else if strings.Contains(line, `"AskUserQuestion"`) || strings.Contains(line, `"tool_result"`) {
			var rec askRecord
			if json.Unmarshal([]byte(line), &rec) == nil && !rec.IsSidechain {
				var blocks []askBlock
				if json.Unmarshal(rec.Message.Content, &blocks) == nil {
					for _, b := range blocks {
						switch {
						case rec.Type == "assistant" && b.Type == "tool_use" && b.Name == "AskUserQuestion" && len(b.Input.Questions) > 0:
							cur, have = pendingAsk{ToolUseID: b.ID, Questions: b.Input.Questions}, true
						case b.Type == "tool_result" && b.ToolUseID != "":
							answered = append(answered, b.ToolUseID)
							if b.ToolUseID == cur.ToolUseID {
								have = false
							}
						}
					}
				}
			}
		}
		if err != nil {
			break
		}
	}
	return cur, have, answered
}

// --- pane side ---------------------------------------------------------------------------------

var (
	askTabRow         = regexp.MustCompile(`^[\s│]*←\s+(.+?)\s+→\s*$`)
	askReviewAnswer   = regexp.MustCompile(`^\s*→\s*(.*?)\s*$`)
	askReviewQuestion = regexp.MustCompile(`^[\s│]*●`)
	askGlyph          = regexp.MustCompile(`[☐☒✔]`)
)

type askTab struct {
	Header   string
	Answered bool
}

// askPane is what the live pane shows of a tabbed menu.
type askPane struct {
	MultiSelect     bool
	Checked         []bool // options and Other, excluding Chat about this
	Continue        string // unnumbered Next/Submit row
	ContinueFocused bool
	Tabs            []askTab // the question tabs, without Submit
	Single          bool     // a lone question without tab row or review screen: a digit submits it
	V2              bool     // the menu of Claude Code 2.1.353 and later
	Review          bool     // the Submit tab ("Review your answers")
	Editing         bool     // the inline free-text field has the cursor
	Question        string   // the displayed question text (question pages)
	Options         []string // numbered rows as displayed, trailing " ✔" removed (question pages)
	Cursor          int      // index in Options of the row with the ❯ cursor, -1 when none
	Answers         []string // "→ answer" lines (review)
	DisplayText     string   // exact review or single-page body, including descriptions, bound to the card
}

// alnumKey folds text to lowercase letters and digits, so markdown the TUI renders (backticks,
// bold, bullets) and line wrapping do not matter when comparing pane text to the transcript.
func alnumKey(s string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(s) {
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			b.WriteRune(r)
		}
	}
	return b.String()
}

func cleanPaneLines(pane string) []string {
	var lines []string
	for _, l := range strings.Split(strings.TrimRight(stripANSI(pane), "\n"), "\n") {
		if strings.TrimSpace(l) != "" {
			lines = append(lines, strings.TrimRight(l, " "))
		}
	}
	return lines
}

// parseTabRow splits "←  ☐ A b  ☒ C  ✔ Submit  →" into its tabs; ok is false unless the row ends
// in the Submit tab.
func parseTabRow(line string) (tabs []askTab, ok bool) {
	m := askTabRow.FindStringSubmatch(line)
	if m == nil {
		return nil, false
	}
	row := m[1]
	idx := askGlyph.FindAllStringIndex(row, -1)
	if len(idx) < 2 {
		return nil, false
	}
	for i, p := range idx {
		end := len(row)
		if i+1 < len(idx) {
			end = idx[i+1][0]
		}
		glyph := row[p[0]:p[1]]
		name := strings.TrimSpace(row[p[1]:end])
		if i == len(idx)-1 {
			return tabs, glyph == "✔" && name == "Submit"
		}
		tabs = append(tabs, askTab{Header: name, Answered: glyph == "☒"})
	}
	return nil, false
}

// parseAskPane reads the live tabbed menu at the bottom of the pane. ok is false when there is
// no tab row, or it is not the live bottom of the screen (an old menu in scrollback).
func parseAskPane(pane string) (askPane, bool) {
	lines := cleanPaneLines(pane)
	row := -1
	ap := askPane{Cursor: -1}
	for i := len(lines) - 1; i >= 0 && i >= len(lines)-claudeMenuMax; i-- {
		// Pick the newest header of either kind; an older tab row in the capture
		// does not turn a single question below it into a tabbed menu.
		if tabs, ok := parseTabRow(lines[i]); ok {
			row, ap.Tabs = i, tabs
			break
		}
		if m := claudeMenuHeader.FindStringSubmatch(lines[i]); m != nil {
			row, ap.Single = i, true
			ap.Tabs = []askTab{{Header: strings.TrimSpace(m[1])}}
			break
		}
		if tabs, single, ok := parseAskHead(lines[i]); ok {
			row, ap.Tabs, ap.Single, ap.V2 = i, tabs, single, true
			break
		}
	}
	if row < 0 {
		return askPane{}, false
	}
	body := lines[row+1:]
	footer := -1
	for i, l := range body {
		if claudeMenuFooter.MatchString(l) {
			footer = i
			ap.Editing = strings.Contains(strings.ToLower(l), "ctrl+g to edit")
			break
		}
	}
	review, v2Review := false, ap.V2 && !ap.Single && footer >= 0 && endsAskReview(body[:footer])
	for _, l := range body {
		if !ap.Single && strings.TrimSpace(l) == "Review your answers" {
			review = true
		}
	}
	switch {
	case v2Review:
		// The review of the 2.1.353 menu: only accepted whole, never read as a question page.
		answers, text := parseAskReview(body, footer, ap.Tabs)
		if answers == nil || !liveMenuTail(body[footer+1:]) {
			return askPane{}, false
		}
		ap.Review, ap.Answers, ap.DisplayText = true, answers, strings.TrimSpace(strings.Join(text, "\n"))
		return ap, true
	case review:
		// No footer on the review screen: it ends at "2. Cancel" and must be at the bottom.
		ready := -1
		for i, l := range body {
			if strings.TrimSpace(l) == "Ready to submit your answers?" {
				ready = i
			}
		}
		if ready < 0 || ready+2 >= len(body) || !liveMenuTail(body[ready+3:]) {
			return askPane{}, false
		}
		choices := body[ready+1 : ready+3]
		for i, want := range []string{"1. Submit answers", "2. Cancel"} {
			row := strings.TrimSpace(choices[i])
			if strings.TrimSpace(strings.TrimPrefix(row, "❯")) != want {
				return askPane{}, false
			}
		}
		if !claudeMenuSelected.MatchString(strings.Join(choices, "\n")) {
			return askPane{}, false
		}
		ap.Review = true
		ap.DisplayText = strings.TrimSpace(strings.Join(body[:ready], "\n"))
		inAnswers, inQuestion := false, false
		for _, l := range body {
			switch {
			case strings.Contains(l, "Ready to submit your answers?"):
				inAnswers = false
			case strings.Contains(l, "Review your answers"):
				inAnswers = true
			case !inAnswers:
			case askReviewQuestion.MatchString(l): // "● question", possibly "│ ● ..." and wrapped
				inQuestion = true
			case askReviewAnswer.MatchString(l):
				inQuestion = false
				ap.Answers = append(ap.Answers, askReviewAnswer.FindStringSubmatch(l)[1])
			case !inQuestion && len(ap.Answers) > 0: // wrapped answer
				ap.Answers[len(ap.Answers)-1] += " " + strings.TrimSpace(l)
			}
		}
		return ap, true
	case footer < 0 || !liveMenuTail(body[footer+1:]):
		return askPane{}, false
	}
	var text []string
	for _, l := range body[:footer] {
		if claudeMenuRule.MatchString(l) {
			continue
		}
		if m := claudeMenuOption.FindStringSubmatch(l); m != nil {
			if m[1] != fmt.Sprint(len(ap.Options)+1) {
				return askPane{}, false
			}
			if strings.Contains(strings.SplitN(l, m[1]+".", 2)[0], "❯") {
				ap.Cursor = len(ap.Options)
			}
			label := strings.TrimSpace(strings.TrimSuffix(m[2], "✔"))
			if strings.HasPrefix(label, "[ ] ") || strings.HasPrefix(label, "[✔] ") {
				ap.MultiSelect = true
				ap.Checked = append(ap.Checked, strings.HasPrefix(label, "[✔] "))
				label = strings.TrimSpace(strings.SplitN(label, "]", 2)[1])
			}
			ap.Options = append(ap.Options, label)
			continue
		}
		control := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(l), "❯"))
		if ap.MultiSelect && (control == "Next" || control == "Submit") {
			ap.Continue = control
			if strings.Contains(l, "❯") {
				ap.Cursor, ap.ContinueFocused = len(ap.Options), true
			}
			continue
		}
		clean := strings.TrimSpace(strings.Trim(strings.TrimSpace(l), "│"))
		if clean != "" && len(ap.Options) == 0 {
			text = append(text, clean)
		}
	}
	ap.Question = strings.Join(text, " ")
	if ap.Single && !ap.MultiSelect {
		ap.DisplayText = strings.Join(body[:footer], "\n")
	}
	if ap.MultiSelect {
		ap.Editing = ap.Cursor == len(ap.Checked)-1
	}
	return ap, len(ap.Options) >= 2
}

// parseAskReview reads the review of the 2.1.353 menu: a "Name:  answer" line per tab in their
// order (a long answer goes on in lines indented deeper), then exactly "1. Submit answers" and
// "2. Cancel" with the cursor on one of them, then the footer. Anything else is not a review.
func parseAskReview(body []string, footer int, tabs []askTab) (answers, text []string) {
	r := footer - 2
	if strings.Count(body[r]+body[r+1], "❯") != 1 {
		return nil, nil
	}
	indent := func(l string) int { return len(l) - len(strings.TrimLeft(l, " ")) }
	names := -1 // how deep the names stand: an answer that goes on can begin with the next name
	for _, l := range body[:r] {
		name := ""
		if len(answers) < len(tabs) {
			name = tabs[len(answers)].Header + ":"
		}
		trimmed := strings.TrimSpace(l)
		switch {
		case claudeMenuRule.MatchString(l):
		case name != "" && strings.HasPrefix(trimmed, name) && (names < 0 || indent(l) == names):
			answer := strings.TrimSpace(strings.TrimPrefix(trimmed, name))
			if answer == "" {
				return nil, nil
			}
			answers, names = append(answers, answer), indent(l)
			text = append(text, l)
		case len(answers) > 0 && indent(l) > names:
			answers[len(answers)-1] += " " + strings.TrimSpace(l)
			text = append(text, l)
		default:
			return nil, nil
		}
	}
	if len(answers) != len(tabs) {
		return nil, nil
	}
	return answers, text
}

func (ap askPane) state() string {
	b, _ := json.Marshal(ap)
	return fmt.Sprintf("%x", sha256.Sum256(b))
}

// Captures include scrollback. A recent menu immediately above an idle prompt
// is not live; allow only known TUI chrome after its footer/Cancel row.
var askStatusLine = regexp.MustCompile(`^(?:[─━]{6,}.*|⏵⏵ .*|\d+ background tasks?\b.*|\? for shortcuts.*)$`)

func liveMenuTail(tail []string) bool {
	if len(tail) >= claudeMenuTail {
		return false
	}
	for _, l := range tail {
		if !askStatusLine.MatchString(strings.TrimSpace(l)) {
			return false
		}
	}
	return true
}

// headersMatch: the tab row is this transcript question set, in order.
func (ap askPane) headersMatch(ask pendingAsk) bool {
	if len(ap.Tabs) != len(ask.Questions) {
		return false
	}
	for i, q := range ask.Questions {
		if alnumKey(ap.Tabs[i].Header) != alnumKey(q.Header) {
			return false
		}
	}
	return true
}

// focus is the page shown: 0..N-1 a question, N the review screen, -1 unknown or ambiguous.
func (ap askPane) focus(ask pendingAsk) int {
	if ap.Review {
		return len(ask.Questions)
	}
	key := alnumKey(ap.Question)
	if key == "" {
		return -1
	}
	hit := -1
	for i, q := range ask.Questions {
		qk := alnumKey(q.Question)
		if qk == key || (len(key) > 24 && (strings.HasPrefix(qk, key) || strings.HasPrefix(key, qk))) {
			if hit >= 0 {
				return -1
			}
			hit = i
		}
	}
	return hit
}

// optionsMatch: the displayed rows are the transcript's options, then the TUI's own rows
// ("Type something." — or the typed text — and "Chat about this").
func (ap askPane) optionsMatch(q askQuestion) bool {
	if ap.MultiSelect != q.MultiSelect || (q.MultiSelect && ((ap.Single && !ap.V2) || len(ap.Checked) != len(q.Options)+1 || ap.Continue == "")) {
		return false
	}
	if len(ap.Options) < len(q.Options)+1 {
		return false
	}
	for i, o := range q.Options {
		if alnumKey(ap.Options[i]) != alnumKey(o.Label) {
			return false
		}
	}
	return true
}

// Single-select answers arrive as labels, not row indices. Never resolve a
// duplicate to the first row when the operator might have tapped the second.
func distinctOptionLabels(options []attentionOption) bool {
	seen := make(map[string]bool, len(options))
	for _, o := range options {
		if o.Label == "" || o.Label != strings.TrimSpace(o.Label) || seen[o.Label] {
			return false
		}
		seen[o.Label] = true
	}
	return true
}

// --- the card ----------------------------------------------------------------------------------

// askMenuInfo builds the answerable card for a live tabbed menu, or ok=false when the pane and
// transcript do not describe the same menu (the caller falls back to the read-only pane view).
func askMenuInfo(pane string, ask pendingAsk) (attentionInfo, bool) {
	ap, ok := parseAskPane(pane)
	if !ok || !ap.headersMatch(ask) || (ap.Single && (ap.focus(ask) != 0 || !ap.optionsMatch(ask.Questions[0]))) {
		return attentionInfo{}, false
	}
	info := attentionInfo{Pending: true, Kind: "question", ID: "claude-askq-" + ask.ToolUseID}
	if ap.Review {
		return reviewInfo(ap, info.ID), true
	}
	answerable, reason := true, ""
	var text []string
	for i, q := range ask.Questions {
		switch {
		case !q.MultiSelect && !distinctOptionLabels(q.Options):
			answerable, reason = false, "These rows cannot be distinguished by label; answer in the terminal or dismiss."
		case len(q.Options) < 1 || len(q.Options)+1 > 9:
			answerable, reason = false, "This menu has too many rows for a key press; answer it in the terminal." // key semantics unverified
		}
		info.Questions = append(info.Questions, attentionQuestion{
			Header: q.Header, ID: fmt.Sprintf("q%d", i), Question: q.Question, Options: q.Options, MultiSelect: q.MultiSelect,
		})
		if q.MultiSelect {
			info.MenuState = ap.state()
		}
		text = append(text, q.Header+": "+q.Question)
	}
	info.Text = strings.Join(text, "\n")
	if answerable {
		info.Actions = []string{"answer", "dismiss"}
	} else {
		info.Actions = []string{"dismiss"}
		info.ReadOnly, info.ReadOnlyReason = true, reason
	}
	return info, true
}

// A fresh phone can finish a walk without reconstructing the original form:
// display the terminal's review verbatim and bind Submit to that exact snapshot.
func reviewInfo(ap askPane, id string) attentionInfo {
	info := attentionInfo{Pending: true, Kind: "question", ID: id, MenuState: ap.state(), Text: ap.DisplayText}
	if len(ap.Answers) == len(ap.Tabs) && answeredBefore(ap, len(ap.Tabs)) {
		info.Actions = []string{"submit", "dismiss"}
	} else {
		info.ReadOnly, info.ReadOnlyReason = true, "The review is incomplete; finish it in the terminal or dismiss it."
		info.Actions = []string{"dismiss"}
	}
	return info
}

// --- answering ---------------------------------------------------------------------------------

// askPick is one question's answer: Option is the 1-based row to press, or 0 for free text.
type askPick struct {
	Option  int
	Text    string
	Options []int
}

func (p askPick) key(q askQuestion) string {
	if p.Option > 0 {
		return alnumKey(q.Options[p.Option-1].Label)
	}
	return alnumKey(p.Text)
}

// askPicks maps the PWA's answers (by question id "q<i>") to picks: an answer equal to an
// option's label picks that row, anything else is typed into the free-text row.
func askPicks(ask pendingAsk, answers []attentionAnswer) ([]askPick, error) {
	picks := make([]askPick, len(ask.Questions))
	seen := make([]bool, len(ask.Questions))
	for _, a := range answers {
		var i int
		if _, err := fmt.Sscanf(a.ID, "q%d", &i); err != nil || i < 0 || i >= len(ask.Questions) || seen[i] || fmt.Sprintf("q%d", i) != a.ID {
			return nil, fmt.Errorf("unknown or repeated question %q", a.ID)
		}
		seen[i] = true
		ans := strings.TrimSpace(a.Answer)
		if ask.Questions[i].MultiSelect {
			picks[i] = askPick{Options: a.Options, Text: strings.Join(strings.Fields(ans), " ")}
			if err := validateMultiPick(ask.Questions[i], picks[i]); err != nil {
				return nil, err
			}
			continue
		}
		if len(a.Options) > 0 {
			return nil, fmt.Errorf("question %d allows only one answer", i+1)
		}
		if ans == "" {
			return nil, fmt.Errorf("empty answer for question %d", i+1)
		}
		picks[i] = askPick{Text: strings.Join(strings.Fields(ans), " ")} // one line: Enter would submit it early
		for j, o := range ask.Questions[i].Options {
			if o.Label == ans {
				picks[i] = askPick{Option: j + 1}
				break
			}
		}
	}
	for i, ok := range seen {
		if !ok {
			return nil, fmt.Errorf("question %d (%s) is unanswered", i+1, ask.Questions[i].Header)
		}
	}
	return picks, nil
}

// askIO is the pane and key access the answer run needs; tests fake it.
type askIO struct {
	initialState    string      // the phone's parsed menu snapshot, checked again before any keys
	answersRecorded func() bool // positive transcript evidence for this submission
	page            bool        // only the page on the screen is known and answered (askpage.go)
	pane            func(ctx context.Context) (string, error)
	text            func(ctx context.Context, s string) error
	named           func(ctx context.Context, key string) error
	enter           func(ctx context.Context) error
	// wait/polls bound how long a key may take to show on screen.
	wait  time.Duration
	polls int
	// stepTimeout, when set, replaces the poll count with a wall-clock budget (at least one check):
	// on a loaded host one pane capture can take seconds, so a poll count alone gives up on a key
	// that is still landing.
	stepTimeout time.Duration
	// progress, when set, is told each step of the walk (for the operator's card).
	progress func(askProgress)
}

// askProgress is one step of an answer walk: Step is "checking", "answering" (N of Total),
// "verifying" or "submitting".
type askProgress struct {
	Step  string `json:"step"`
	N     int    `json:"n,omitempty"`
	Total int    `json:"total,omitempty"`
}

func (io askIO) report(step string, n, total int) {
	if io.progress != nil {
		io.progress(askProgress{Step: step, N: n, Total: total})
	}
}

var errAskChanged = fmt.Errorf("question menu changed or cleared")

func askChanged(why string) error { return fmt.Errorf("%w: %s", errAskChanged, why) }

// read captures and parses the live menu.
func (io askIO) read(ctx context.Context, ask pendingAsk) (askPane, error) {
	pane, err := io.pane(ctx)
	if err != nil {
		return askPane{}, err
	}
	ap, ok := parseAskPane(pane)
	if !ok {
		return askPane{}, askChanged("no live menu on screen")
	}
	if io.page {
		ap = ap.alone()
	}
	if !ap.headersMatch(ask) {
		return askPane{}, askChanged("tabs differ from the pending question")
	}
	return ap, nil
}

// until polls until cond holds on the parsed pane (or the menu is gone, when goneOK).
func (io askIO) until(ctx context.Context, ask pendingAsk, goneOK bool, cond func(askPane) bool) (bool, error) {
	start := time.Now()
	var lastErr error
	for i := 0; i == 0 || (io.stepTimeout > 0 && time.Since(start) < io.stepTimeout) || (io.stepTimeout <= 0 && i < io.polls); i++ {
		if i > 0 {
			select {
			case <-ctx.Done():
				return false, ctx.Err()
			case <-time.After(io.wait):
			}
		}
		pane, err := io.pane(ctx)
		if goneOK && io.answersRecorded != nil && io.answersRecorded() {
			return true, nil
		}
		if err != nil {
			if goneOK && io.answersRecorded != nil && ctx.Err() == nil {
				lastErr = err
				continue // the transcript may still record the answer during this step
			}
			return false, err
		}
		lastErr = nil
		ap, ok := parseAskPane(pane)
		if !ok {
			if goneOK && menuExitVisible(pane) {
				return true, nil
			}
			continue
		}
		if io.page {
			ap = ap.alone()
		}
		if !ap.headersMatch(ask) {
			lastErr = askChanged("tabs changed while waiting for a key")
			if goneOK && io.answersRecorded != nil {
				continue // the next menu can appear before the receipt is flushed
			}
			return false, lastErr
		}
		if cond(ap) {
			return true, nil
		}
	}
	return false, lastErr
}

var askReturnedPrompt = regexp.MustCompile(`^[\s│]*[❯>]\s*[│]?\s*$`)

// A parser miss alone isn't a closed menu: an empty redraw or new footer /
// status row could hide a still-live question. Require the returning prompt,
// answered-tool acknowledgement, or fresh working indicator instead.
func menuExitVisible(pane string) bool {
	lines := cleanPaneLines(pane)
	working := false
	for i := len(lines) - 1; i >= 0 && i >= len(lines)-claudeMenuMax; i-- {
		line := strings.TrimSpace(lines[i])
		if claudeMenuFooter.MatchString(line) || claudeMenuHeader.MatchString(line) || askTabRow.MatchString(line) || line == "Review your answers" || claudeMenuSelected.MatchString(line) {
			return false
		}
		// Only the head of the 2.1.353 menu above its footer says the menu is still there: a line
		// of text that starts with "Ask" above a closed menu does not.
		if _, _, ok := parseAskHead(line); ok {
			for _, below := range lines[i+1:] {
				if claudeMenuFooter.MatchString(below) {
					return false
				}
			}
		}
		ack, bullet := strings.CutPrefix(line, "⏺")
		if askReturnedPrompt.MatchString(line) || (bullet && strings.HasPrefix(strings.TrimSpace(ack), "User answered Claude's questions:")) {
			return true
		}
		if i >= len(lines)-liveTailLines && (spinnerLineRe.MatchString(line) || strings.Contains(strings.ToLower(line), "esc to interrupt")) {
			working = true
		}
	}
	return working
}

func (io askIO) waitClosed(ctx context.Context, ask pendingAsk) (bool, error) {
	closed, err := io.until(ctx, ask, true, func(askPane) bool { return false })
	if !closed && err == nil {
		err = fmt.Errorf("the key was sent but the menu is still open; check the current menu")
	}
	return closed, err
}

// answerAsk walks the menu: back to the first tab, per question (re-verify, press, wait for the
// next page), then the review screen is compared with the picks before "1" submits. Any
// mismatch stops before the next key. done is the number of questions already pressed.
func answerAsk(ctx context.Context, io askIO, ask pendingAsk, picks []askPick) (done int, cleared bool, err error) {
	n := len(ask.Questions)
	if len(picks) != n {
		return 0, false, fmt.Errorf("need %d answers", n)
	}
	for i, q := range ask.Questions {
		if len(q.Options) < 1 || len(q.Options)+1 > 9 {
			return 0, false, fmt.Errorf("question %q cannot be answered from here; use the terminal", q.Header)
		}
		if q.MultiSelect {
			if err := validateMultiPick(q, picks[i]); err != nil {
				return 0, false, err
			}
			continue
		}
		if picks[i].Option < 0 || picks[i].Option > len(q.Options) || (picks[i].Option == 0 && picks[i].Text == "") {
			return 0, false, fmt.Errorf("invalid answer for %q", q.Header)
		}
	}
	io.report("checking", 0, n)
	if ask.transcript != "" {
		io.answersRecorded = ask.recordedAnswers(picks)
	}
	ap, err := io.read(ctx, ask)
	if err != nil {
		return 0, false, err
	}
	if io.initialState != "" && ap.state() != io.initialState {
		return 0, false, askChanged("stale card; refresh the question before answering")
	}
	if ap.Editing {
		return 0, false, askChanged("a free-text answer is being typed in the terminal")
	}
	f := ap.focus(ask)
	if f < 0 {
		return 0, false, askChanged("cannot tell which tab is showing")
	}
	if ap.Single && (n != 1 || f != 0) {
		return 0, false, askChanged("the single question on screen is not the pending one")
	}
	// Resume: an earlier walk (cut off by a dropped connection or a slow host) already entered the
	// tabs before the one showing. Never answer a tab twice: pick up at the focused, still
	// unanswered tab, or go straight to the review when every tab is answered. The review check
	// below still compares every answer, including the earlier ones, with the picks.
	start := 0
	if f > 0 && !ap.Single && answeredBefore(ap, f) && (f == n || !ap.Tabs[f].Answered) {
		start = f
	}
	if start == 0 && f != 0 {
		for target := f - 1; target >= 0; target-- {
			live, err := io.read(ctx, ask)
			if err != nil {
				return 0, false, err
			}
			if live.state() != ap.state() {
				return 0, false, askChanged("menu changed before tab navigation")
			}
			if err := io.named(ctx, "Left"); err != nil {
				return 0, false, err
			}
			ok, err := io.until(ctx, ask, false, func(p askPane) bool {
				if !p.Review && !p.Editing && p.focus(ask) == target {
					ap = p
					return true
				}
				return false
			})
			if err != nil || !ok {
				return 0, false, orChanged(err, "could not return to the first question")
			}
		}
	}
	expectedState := ap.state()
	done = start
	for i, q := range ask.Questions {
		if i < start {
			continue
		}
		ap, err := io.read(ctx, ask)
		if err != nil {
			return done, false, err
		}
		if ap.state() != expectedState {
			return done, false, askChanged("menu changed before answering; refresh the question")
		}
		if ap.Editing || ap.focus(ask) != i || !ap.optionsMatch(q) {
			return done, false, askChanged(fmt.Sprintf("question %d is not the one showing", i+1))
		}
		io.report("answering", i+1, n)
		pk := picks[i]
		if q.MultiSelect {
			if err := io.multiSelect(ctx, ask, i, ap, pk); err != nil {
				return done, false, err
			}
			if ap.Single && ap.V2 { // no review: Enter on the Submit row (sent by multiSelect) submitted it
				done = i + 1
				io.report("submitting", n, n)
				cleared, err = io.waitClosed(ctx, ask)
				return done, cleared, err
			}
		} else if pk.Option > 0 {
			if err := io.text(ctx, fmt.Sprint(pk.Option)); err != nil {
				return done, false, err
			}
		} else if err := io.freeText(ctx, ask, i, ap, pk.Text); err != nil {
			return done, false, err
		}
		done = i + 1
		if ap.Single { // no review screen: the press submitted it
			io.report("submitting", n, n)
			cleared, err = io.waitClosed(ctx, ask)
			return done, cleared, err
		}
		if io.page {
			ok, err := io.until(ctx, ask, false, func(p askPane) bool { return p.Review || p.focus(ask) != 0 || !p.optionsMatch(q) })
			if err != nil || !ok {
				return done, false, orChanged(err, "the menu did not go on to its next page")
			}
			return done, false, nil
		}
		// The last answer can submit directly. Only send the review key if
		// we actually observed the review and verified every displayed answer.
		advanced := false
		ok, err := io.until(ctx, ask, done == n, func(p askPane) bool {
			if !p.Editing && p.focus(ask) == i+1 {
				advanced = true
				expectedState = p.state()
				return true
			}
			return false
		})
		if err != nil || !ok {
			return done, false, orChanged(err, "the menu did not advance")
		}
		if !advanced {
			return done, true, nil
		}
	}
	io.report("verifying", n, n)
	observedMenu := false
	ok, err := io.until(ctx, ask, start < n, func(p askPane) bool {
		ap, observedMenu = p, true
		return true
	})
	if err != nil || !ok {
		return done, false, orChanged(err, "could not confirm the review or submission")
	}
	if !observedMenu {
		return done, true, nil
	}
	if ap.state() != expectedState {
		return done, false, askChanged("review changed before submitting")
	}
	if !ap.Review || len(ap.Answers) != n {
		return done, false, askChanged("the review screen is not showing")
	}
	for i, q := range ask.Questions {
		matches := alnumKey(ap.Answers[i]) == picks[i].key(q)
		if q.MultiSelect {
			matches = multiReviewMatches(ap.Answers[i], q, picks[i])
		}
		if !matches {
			return done, false, askChanged(fmt.Sprintf("review shows %q for question %d, not the answer sent; not submitted", ap.Answers[i], i+1))
		}
	}
	io.report("submitting", n, n)
	if err := io.text(ctx, "1"); err != nil {
		return done, false, err
	}
	cleared, err = io.waitClosed(ctx, ask)
	return done, cleared, err
}

// askPartialError says how far a walk got: Done of Total answers are in the menu and a retry
// finishes from where the menu stands (answerAsk resumes at the first unanswered tab). The phone
// shows it as "3 of 4 sent", not "Not sent".
type askPartialError struct {
	Done, Total int
	Err         error
}

func (e *askPartialError) Error() string {
	return fmt.Sprintf("%d of %d answers are entered: %v", e.Done, e.Total, e.Err)
}

func (e *askPartialError) Unwrap() error { return e.Err }

// answeredBefore: tabs 0..f-1 all show as answered.
func answeredBefore(ap askPane, f int) bool {
	if f > len(ap.Tabs) {
		f = len(ap.Tabs)
	}
	for _, t := range ap.Tabs[:f] {
		if !t.Answered {
			return false
		}
	}
	return true
}

func orChanged(err error, why string) error {
	if err != nil {
		return err
	}
	return askChanged(why)
}

// askPlaceholder is the free-text row until something is typed into it.
const askPlaceholder = "Type something."

// placeholder is what an empty free-text row shows: "Type something else" in the 2.1.353 menu,
// "Type something" with several choices, else "Type something.".
func (ap askPane) placeholder() string {
	if ap.V2 {
		return "Type something else"
	}
	if ap.MultiSelect {
		return "Type something"
	}
	return askPlaceholder
}

// maxEraseRunes bounds how much earlier text is deleted with BSpace.
const maxEraseRunes = 200

// freeText types text into question i's free-text row. A fresh row opens with its digit; a row
// that still holds text typed earlier (the TUI keeps it, and its digit would just select it) is
// reached with Down, emptied with BSpace and retyped. Enter is only sent once the row shows
// exactly the text.
func (io askIO) freeText(ctx context.Context, ask pendingAsk, i int, ap askPane, text string) error {
	q := ask.Questions[i]
	row := len(q.Options)
	if alnumKey(text) == "" {
		return fmt.Errorf("a typed answer needs at least one letter or digit")
	}
	prior := ap.Options[row]
	editing := func(p askPane) bool { return p.Editing && !p.Review && p.focus(ask) == i && p.Cursor == row }
	if strings.ToLower(prior) == strings.ToLower(ap.placeholder()) {
		if err := io.text(ctx, fmt.Sprint(row+1)); err != nil {
			return err
		}
	} else {
		erase := len([]rune(prior))
		if ap.Cursor < 0 || ap.Cursor > row {
			return askChanged("cannot tell where the cursor is")
		}
		if erase > maxEraseRunes {
			return askChanged("the free-text row already holds a long answer; use the terminal")
		}
		for k := ap.Cursor; k < row; k++ {
			if err := io.named(ctx, "Down"); err != nil {
				return err
			}
		}
		if ok, err := io.until(ctx, ask, false, editing); err != nil || !ok {
			return orChanged(err, "could not reach the free-text row")
		}
		for k := 0; k < erase; k++ {
			if err := io.named(ctx, "BSpace"); err != nil {
				return err
			}
		}
	}
	if ok, err := io.until(ctx, ask, false, editing); err != nil || !ok {
		return orChanged(err, "the free-text field did not open")
	}
	if err := io.text(ctx, text); err != nil {
		return err
	}
	shows := func(p askPane) bool {
		if !editing(p) || len(p.Options) <= row {
			return false
		}
		got, want := alnumKey(p.Options[row]), alnumKey(text)
		// a long answer wraps in the row; its first line is a long enough prefix
		return got == want || (len(got) >= 40 && strings.HasPrefix(want, got))
	}
	if ok, err := io.until(ctx, ask, false, shows); err != nil || !ok {
		return orChanged(err, "the typed text is not what the row shows; not confirmed")
	}
	return io.enter(ctx)
}
