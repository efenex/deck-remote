package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"slices"
	"strings"
	"sync"
	"time"
)

type claudeAdapter struct{ s *server }

func (a claudeAdapter) Capabilities(_ context.Context, se sessionInfo) sessionCapabilities {
	return sessionCapabilities{
		Structured: true, History: true, Replies: true, Activity: true, Ask: true,
		Slash: true, Queue: true, Attention: true, Approvals: true,
		SlashCommands: claudeSlashCapabilities,
		Subagents:     childCapabilities(se),
	}
}

func (a claudeAdapter) observe(ctx context.Context, se sessionInfo, pane string, paneOK bool) (observation, error) {
	reply := a.s.observeReply(ctx, se)
	obs := a.s.observeActivity(ctx, se, pane, paneOK)
	obs.claude = reply
	if reply.err == nil {
		obs.LastReply = cleanReplyContent(reply.out.Content)
		obs.LastActivity, _ = parseRFC3339(reply.out.Timestamp)
	}
	obs.State = "idle"
	if obs.Activity.Working {
		obs.State = "working"
	}
	// pendingAsk must see this resolution, including a CLI correction,
	// before applyLegacy publishes it. A fallback pane is activity-only.
	obs.Attention, _ = a.attention(se, pane, paneOK, &reply.next)
	return obs, nil
}

func parseRFC3339(s string) (int64, error) {
	t := tsUnix(s)
	if t == 0 {
		return 0, fmt.Errorf("invalid timestamp")
	}
	return t, nil
}

func (a claudeAdapter) History(ctx context.Context, se sessionInfo) ([]histMsg, error) {
	out, err := a.s.claudeReply(ctx, se)
	if err != nil {
		return nil, err
	}
	path := findTranscript(out.ClaudeSessionID, se.Path)
	if path == "" {
		return nil, nil
	}
	return parseTranscript(path)
}

func (a claudeAdapter) Attention(_ context.Context, se sessionInfo, pane string, paneOK bool) (attentionInfo, error) {
	return a.attention(se, pane, paneOK, nil)
}

func (a claudeAdapter) attention(se sessionInfo, pane string, paneOK bool, prior *replyState) (attentionInfo, error) {
	ask, have, answered := a.askEvidence(se, prior)
	if !paneOK {
		return attentionInfo{Unavailable: true, answered: answered}, nil
	}
	if claudeIdle(pane) {
		return attentionInfo{answered: answered}, nil
	}
	if !isClaudePermissionPrompt(pane) {
		ap, parsed := parseAskPane(pane)
		var info attentionInfo
		if parsed && have {
			if menu, ok := askMenuInfo(pane, ask); ok {
				info = menu
				info.transcriptID = ask.ToolUseID
			}
		}
		if !info.Pending && ap.Review && parsed {
			id := "claude-review-" + ap.state()
			if ap.V2 {
				id = pageID(ap)
			}
			info = reviewInfo(ap, id)
		}
		if !info.Pending {
			info, _ = claudeQuestionInfo(pane)
		}
		if !info.Pending {
			if info = unknownMenuInfo(pane, ask, have); info.Pending && have {
				info.transcriptID = ask.ToolUseID
			}
		}
		if info.Pending {
			if info.frame = questionFrame(pane); info.unread {
				info.frame = info.ID
			}
		} else {
			info.Unavailable = true
		}
		info.answered = answered
		return info, nil
	}
	// The "will automatically block this request in M:SS" line ticks every second; it is
	// not part of the dialog's identity (the fingerprint must survive the tick) and goes to
	// the card as a deadline instead of text.
	stable, remaining := stripClaudeCountdown(pane)
	dialog := readClaudeDialog(stable)
	info := attentionInfo{
		Pending: true, Kind: "approval", ID: fmt.Sprintf("claude-approval-%x", hashStr(dialog.uncut)),
		Text: dialog.text, Actions: []string{"approve-once"},
	}
	info.unanchored = !dialog.anchored
	if dialog.anchored {
		info.what = claudePromptKind(dialog.text)
	}
	info.hold = claudeHoldKind(dialog, remaining >= 0)
	info.frame = approvalFrame(dialog.text)
	if !dialog.whole {
		info = info.partial()
	}
	info.answered = answered
	if remaining >= 0 {
		info.ExpiresAt = claudeNow().Add(remaining).Unix()
	}
	return info, nil
}

func (a claudeAdapter) Deliver(context.Context, sessionInfo, string, string, string, bool) (deliveryResult, error) {
	return deliveryResult{}, fmt.Errorf("Claude delivery uses the compatibility turn runner")
}

func (a claudeAdapter) Interrupt(context.Context, sessionInfo, string, bool) (bool, error) {
	return false, fmt.Errorf("structured interruption is unavailable for Claude")
}

func (a claudeAdapter) RespondAttention(ctx context.Context, se sessionInfo, req attentionResponseRequest) (attentionResponseResult, error) {
	if req.Action == "answer" || req.Action == "submit" || req.Action == "dismiss" {
		return a.answerQuestion(ctx, se, req)
	}
	if req.Action != "approve-once" {
		return attentionResponseResult{}, fmt.Errorf("Claude supports approve-once and answering a multi-question menu; answer other menus in the terminal")
	}
	pane, err := a.s.guardedPane(ctx, se, &req)
	if err != nil {
		return attentionResponseResult{}, err
	}
	info, _ := a.Attention(ctx, se, pane, true)
	if !info.Pending || info.Kind != "approval" || info.ID != req.AttentionID {
		return attentionResponseResult{}, fmt.Errorf("approval dialog changed or cleared")
	}
	if !slices.Contains(info.Actions, req.Action) {
		return attentionResponseResult{}, errPartialRequest
	}
	// Revalidate immediately before the keystrokes.
	pane, err = a.s.guardedPane(ctx, se, &req)
	if err != nil || !isClaudePermissionPrompt(pane) {
		return attentionResponseResult{}, fmt.Errorf("approval dialog changed or cleared")
	}
	if cur, _ := a.Attention(ctx, se, pane, true); cur.ID != req.AttentionID {
		return attentionResponseResult{}, fmt.Errorf("approval dialog changed")
	}
	if _, busy := askRunning.LoadOrStore(se.ID, true); busy {
		return attentionResponseResult{}, errAskBusy // the first tap's key may be answering it now
	}
	defer askRunning.Delete(se.ID)
	mark := a.transcriptMark(se)
	if err := a.s.sendKeyText(ctx, se.ID, "1"); err != nil {
		return attentionResponseResult{}, err
	}
	// Nothing blind after the first key: if "1" already answered, an Enter would approve
	// the next prompt unseen. By default there is no second key at all.
	if a.s.cfg.approveEnter && a.stillSameDialog(ctx, se, &req, pane, mark) {
		if err := a.s.sendKeyEnter(ctx, se.ID); err != nil {
			return attentionResponseResult{}, err
		}
	}
	res := attentionResponseResult{SessionID: se.ID, AttentionID: req.AttentionID, Responded: true}
	if res.Cleared = a.s.pollDialogCleared(ctx, se.ID); !res.Cleared {
		res.Reason = "The key was sent, but a request is still on the screen. Look at it before you approve again."
	}
	return res, nil
}

// transcriptMark changes with every record Claude writes for this session, "" when no
// transcript is known. A waiting prompt writes nothing; an answered one does before the
// next prompt can come up.
func (a claudeAdapter) transcriptMark(se sessionInfo) string {
	if a.s.replies == nil {
		return ""
	}
	e, mark := a.s.replies.confirmed(se.ID), ""
	for _, id := range []string{e.envID, e.claudeID, se.ClaudeSessionID} {
		if path := findTranscript(id, se.Path); path != "" {
			if fi, err := os.Stat(path); err == nil {
				mark += fmt.Sprintf("%s:%d:%d;", path, fi.Size(), fi.ModTime().UnixNano())
			}
		}
	}
	return mark
}

// stillSameDialog looks at the screen for a second after the first key. Only when every look
// shows the same dialog under the same rows, and Claude recorded nothing since, is it the
// request that was approved and not an identical one after it. Any doubt is a no.
func (a claudeAdapter) stillSameDialog(ctx context.Context, se sessionInfo, req *attentionResponseRequest, before, mark string) bool {
	want, ok := screenToDialogEnd(before)
	if !ok || mark == "" {
		return false
	}
	for range 3 {
		select {
		case <-ctx.Done():
			return false
		case <-time.After(approveWait):
		}
		pane, err := a.s.guardedPane(ctx, se, req)
		if err != nil || !isClaudePermissionPrompt(pane) {
			return false
		}
		if now, ok := screenToDialogEnd(pane); !ok || now != want {
			return false
		}
	}
	return a.transcriptMark(se) == mark
}

// pendingAsk finds the session's unanswered AskUserQuestion in its transcript. The candidate
// Claude ids are the ones claudeReply trusts (live env, last confirmed, the list's).
func (a claudeAdapter) pendingAsk(se sessionInfo) (pendingAsk, bool) {
	ask, ok, _ := a.askEvidence(se, nil)
	return ask, ok
}

func (a claudeAdapter) askEvidence(se sessionInfo, e *replyState) (pendingAsk, bool, []string) {
	if e == nil {
		if a.s == nil || a.s.replies == nil {
			return pendingAsk{}, false, nil
		}
		state := a.s.replies.confirmed(se.ID)
		e = &state
	}
	var ask pendingAsk
	var answered []string
	seen := make(map[string]bool)
	for _, id := range []string{e.envID, e.claudeID, se.ClaudeSessionID} {
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		if path := findTranscript(id, se.Path); path != "" {
			candidate, ok, results := askEvidence(path)
			answered = append(answered, results...)
			if ok && ask.ToolUseID == "" {
				ask = candidate
			}
		}
	}
	return ask, ask.ToolUseID != "" && !slices.Contains(answered, ask.ToolUseID), answered
}

// askRunning keeps two phones from walking the same menu at once.
var askRunning sync.Map

// errAskBusy: another tap's walk owns the menu. It is that tap's outcome that matters, so this
// refusal is only the second tapper's HTTP reply, not an event for every listener.
var errAskBusy = errors.New("an answer for this session is already being sent")

// answerQuestion answers a tabbed multi-question menu through the gated send-keys path
// (typed.go: act token + operator identity guard the endpoint). The card, the transcript and
// the live pane are re-checked here and again before every key batch (answerAsk).
func (a claudeAdapter) answerQuestion(ctx context.Context, se sessionInfo, req attentionResponseRequest) (attentionResponseResult, error) {
	pane, err := a.s.guardedPane(ctx, se, &req)
	if err != nil {
		return attentionResponseResult{}, err
	}
	info, _ := a.Attention(ctx, se, pane, true)
	if !info.Pending || info.Kind != "question" || info.ID != req.AttentionID {
		return attentionResponseResult{}, fmt.Errorf("question menu changed or cleared")
	}
	if !slices.Contains(info.Actions, req.Action) {
		return attentionResponseResult{}, fmt.Errorf("this menu does not offer that action; refresh it or use the terminal")
	}
	if info.MenuState != "" && req.MenuState != info.MenuState {
		return attentionResponseResult{}, askChanged("stale card; refresh the question before answering")
	}
	if _, busy := askRunning.LoadOrStore(se.ID, true); busy {
		return attentionResponseResult{}, errAskBusy
	}
	defer askRunning.Delete(se.ID)
	var panes, keys int
	t0 := time.Now()
	io := askIO{
		initialState: req.MenuState,
		pane:         func(ctx context.Context) (string, error) { panes++; return a.s.guardedPane(ctx, se, &req) },
		text:         func(ctx context.Context, t string) error { keys++; return a.s.sendKeyText(ctx, se.ID, t) },
		named:        func(ctx context.Context, k string) error { keys++; return a.s.sendNamedKey(ctx, se.ID, k) },
		enter:        func(ctx context.Context) error { keys++; return a.s.sendKeyEnter(ctx, se.ID) },
		// 100 ms polls on the operator lane: a key shows on screen within a frame or two
		wait: 100 * time.Millisecond, polls: 40,
		// a loaded host (load avg 44 on 2026-10-31) can take seconds per capture: wait on the clock too
		stepTimeout: 12 * time.Second,
		progress: func(p askProgress) {
			a.s.hub.publish(map[string]any{
				"type": "attention-progress", "sessionId": se.ID, "attentionId": req.AttentionID,
				"step": p.Step, "n": p.N, "total": p.Total, "ts": time.Now().Unix(),
			})
		},
	}
	if req.Action != "answer" {
		var ask pendingAsk
		if req.Action == "submit" && strings.HasPrefix(req.AttentionID, "claude-askq-") {
			var ok bool
			ask, ok = a.pendingAsk(se)
			if !ok || "claude-askq-"+ask.ToolUseID != req.AttentionID {
				return attentionResponseResult{}, errAskChanged
			}
		}
		// Check the exact card *again* under the walk lock, immediately before
		// Esc or the review's Submit key. Neither key may reach the next prompt.
		live, err := io.pane(ctx)
		if err != nil {
			return attentionResponseResult{}, err
		}
		cur, _ := a.Attention(ctx, se, live, true)
		ap, ok := parseAskPane(live)
		if !ok || cur.ID != req.AttentionID || cur.MenuState != req.MenuState || !slices.Contains(cur.Actions, req.Action) {
			return attentionResponseResult{}, askChanged("refresh the menu before acting")
		}
		if req.Action == "dismiss" {
			err = io.named(ctx, "Escape")
		} else {
			if ask.transcript != "" {
				picks := make([]askPick, len(ap.Answers))
				for i, answer := range ap.Answers {
					picks[i].Text = answer
				}
				io.answersRecorded = ask.recordedAnswers(picks)
			}
			err = io.text(ctx, "1") // verified review row: digit selects and submits
		}
		if err != nil {
			return attentionResponseResult{}, err
		}
		if len(ask.Questions) == 0 {
			for _, tab := range ap.Tabs {
				ask.Questions = append(ask.Questions, askQuestion{Header: tab.Header})
			}
		}
		cleared, err := io.waitClosed(ctx, ask)
		return attentionResponseResult{SessionID: se.ID, AttentionID: req.AttentionID, Responded: err == nil, Cleared: cleared}, err
	}
	var ask pendingAsk
	if info.page {
		ask = io.pageWalk(info.Questions[0], pane)
	} else if strings.HasPrefix(info.ID, "claude-question-") {
		// The fallback card already excluded the two TUI controls. Drive the
		// same verified single-question walk, including its inline Other field.
		q := info.Questions[0]
		ask.Questions = []askQuestion{{Header: q.Header, Question: q.Question, Options: q.Options}}
	} else {
		var ok bool
		ask, ok = a.pendingAsk(se)
		if !ok || "claude-askq-"+ask.ToolUseID != req.AttentionID {
			return attentionResponseResult{}, errAskChanged
		}
	}
	picks, err := askPicks(ask, req.Answers)
	if err != nil {
		return attentionResponseResult{}, err
	}
	done, cleared, err := answerAsk(ctx, io, ask, picks)
	log.Printf("answer walk %s: %d question(s), %d pane read(s), %d key send(s), %s, err=%v", se.ID, len(ask.Questions), panes, keys, time.Since(t0).Round(time.Millisecond), err)
	if err != nil {
		if done > 0 {
			// Not a plain failure: those answers are in the menu, and sending again finishes the rest.
			err = &askPartialError{Done: done, Total: len(ask.Questions), Err: err}
		}
		return attentionResponseResult{}, err
	}
	res := attentionResponseResult{SessionID: se.ID, AttentionID: req.AttentionID, Responded: true, Cleared: cleared}
	if io.page && !cleared {
		res.Reason = "✓ answered; the menu goes on"
	}
	return res, nil
}
