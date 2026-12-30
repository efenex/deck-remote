package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

// Answers on their way to tower (27 December 2026: an answer was thrown away because tower had been
// busy for five minutes). An accepted answer stands here, on disk, until tower has it: no time limit,
// in order, over a restart, never twice.
//
// It goes the way of a chat message: agent-deck's durable queue (`session send --queue`), which hands
// a message over while Claude works. That queue gives up after 30 minutes and then says "failed",
// which means that nothing was typed; only then, or when it refused the answer, is it handed over
// again. What may have been typed is never sent again.
//
// The file is for tower too (0600, <state>/deck-remote-tower-outbox.json): the text of an answer that
// did not arrive yet, or of which that is not certain (state "unknown"). A delivered one is taken out.

const (
	outboxMax     = 32               // waiting answers
	outEnqueueFor = 2 * time.Minute  // agent-deck may take this long to accept one on a loaded machine
	outProofFor   = 10 * time.Minute // agent-deck looks for the text in tower's transcript for this long after typing
)

type outItem struct {
	ID     string `json:"id"` // request id
	Ask    string `json:"ask"`
	Text   string `json:"text"`
	Rev    string `json:"ask_revision,omitempty"` // of a button
	Client string `json:"client,omitempty"`       // of a typed one (tower_typed.go)
	State  string `json:"state"`                  // waiting | failed | unknown
	Why    string `json:"why,omitempty"`          // what it waits for
	Since  string `json:"since"`
	At     int64  `json:"at"` // unix ms
	// The whole line for tower, made when the answer was accepted: the revision and the Face ID in it
	// are those of that moment, however late it arrives.
	Msg    string      `json:"message"`
	Choice *choiceSend `json:"choice,omitempty"` // the record of a button (tower_choices.go)

	Handed int64  `json:"handed,omitempty"`  // unix ms, before agent-deck is started: from here on it may be in its queue
	SendID string `json:"send_id,omitempty"` // agent-deck's id
	Tries  int    `json:"tries,omitempty"`
	Cancel bool   `json:"cancel,omitempty"` // this program asked agent-deck to take it out of its queue

	Hand  string `json:"hand,omitempty"`  // its number, when another device brought it (device_answers.go)
	Typed bool   `json:"typed,omitempty"` // to be typed, as a chat message of the phone
	Void  string `json:"void,omitempty"`  // why it must not go any more

	next     time.Time // not before
	queued   bool      // agent-deck said: nothing typed yet
	typed    bool      // it left agent-deck's queue, the next answer may go
	swapping bool      // another answer is about to take its place
	told     string    // the last "waiting" event
}

func (s *server) outboxPath() string {
	return filepath.Join(stateDir(s.cfg.homeDir), "deck-remote-tower-outbox.json")
}

func (s *server) loadOutboxLocked() {
	if s.outbox != nil {
		return
	}
	s.outbox = []*outItem{}
	b, err := os.ReadFile(s.outboxPath())
	if os.IsNotExist(err) {
		return
	}
	if err == nil {
		if err = json.Unmarshal(b, &s.outbox); err == nil && !slices.Contains(s.outbox, nil) {
			return
		}
	}
	// Keep the text for a person: the next save would write over it. While that cannot be done nothing
	// is stored, and so no answer is accepted.
	s.outbox = []*outItem{}
	s.outBad = os.Rename(s.outboxPath(), fmt.Sprintf("%s.bad-%d", s.outboxPath(), time.Now().Unix()))
	log.Printf("tower: waiting answers unreadable: %v; put aside: %v", err, s.outBad == nil)
}

func (s *server) saveOutboxLocked() error {
	if s.outBad != nil {
		return s.outBad
	}
	b, err := json.MarshalIndent(s.outbox, "", "  ")
	if err == nil {
		tmp := s.outboxPath() + ".tmp"
		if err = os.WriteFile(tmp, b, 0o600); err == nil {
			err = os.Rename(tmp, s.outboxPath())
		}
	}
	if err != nil {
		log.Printf("tower: waiting answers not saved: %v", err)
	}
	return err
}

func (s *server) outItemLocked(id string) *outItem {
	for _, it := range s.outbox {
		if it.ID == id {
			return it
		}
	}
	return nil
}

func (s *server) outWaitingLocked(id string) bool {
	it := s.outItemLocked(id)
	return it != nil && it.State == typedWaiting
}

// outChoiceLocked is the waiting answer behind this button record.
func (s *server) outChoiceLocked(ask string, rec choiceSend) *outItem {
	s.loadOutboxLocked()
	for _, it := range s.outbox {
		if it.State == typedWaiting && it.Ask == ask && it.Choice != nil && *it.Choice == rec {
			return it
		}
	}
	return nil
}

// swappable: nothing of it was typed, as far as anybody knows, so another answer can take its place.
func (it *outItem) swappable() bool {
	return it.Handed == 0 || it.SendID != "" && it.queued && !it.typed
}

var errOutboxFull = errors.New("tower reply queue is full")

// addOut stores an accepted answer, in the place of the one with id old when there is one. Nothing
// was sent when it fails.
func (s *server) addOut(it outItem, old string) error {
	s.towerMu.Lock()
	defer s.towerMu.Unlock()
	s.loadOutboxLocked()
	was, n := s.outbox, 0
	next := []*outItem{}
	for _, x := range was {
		// what did not arrive earlier goes when the same question is answered again, or after a week
		gone := x.State != typedWaiting && ((x.Hand == it.Hand || x.Choice != nil) && x.Ask == it.Ask && (x.Choice == nil) == (it.Choice == nil) || time.Since(time.UnixMilli(x.At)) > typedLostFor)
		if x.ID == old || gone {
			continue
		}
		if x.State == typedWaiting {
			n++
		}
		next = append(next, x)
	}
	if n >= outboxMax {
		return errOutboxFull
	}
	replaced := ""
	if i := slices.IndexFunc(was, func(x *outItem) bool { return x.ID == old }); i >= 0 {
		replaced = was[i].Hand
	}
	it.State, it.Since = typedWaiting, time.UnixMilli(it.At).UTC().Format(time.RFC3339)
	s.outbox = append(next, &it)
	if err := s.saveOutboxLocked(); err != nil {
		s.outbox = was
		return err
	}
	if replaced != "" {
		s.hand.end(replaced, handNo, "you answered it again on your phone")
	}
	return nil
}

// startSwap makes room for another answer to the same question. ok: nothing of the waiting one was
// typed or will be, it only has to be replaced (addOut) or given back (endSwap).
func (s *server) startSwap(ask string, rec choiceSend) (id string, ok bool) {
	return s.holdOut(func() *outItem { return s.outChoiceLocked(ask, rec) })
}

// holdOut is that for any waiting answer; find is called with towerMu held.
func (s *server) holdOut(find func() *outItem) (id string, ok bool) {
	s.towerMu.Lock()
	it := find()
	if it == nil || it.swapping || !it.swappable() {
		s.towerMu.Unlock()
		return "", false
	}
	it.swapping = true
	sendID := it.SendID
	if sendID != "" {
		it.Cancel = true // before asking: a cancelled send without an answer to us is handed over again
		if s.saveOutboxLocked() != nil {
			it.swapping, it.Cancel = false, false
			s.towerMu.Unlock()
			return "", false
		}
	}
	id = it.ID
	s.towerMu.Unlock()
	if sendID == "" {
		return id, true
	}
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second) // the phone waits 12 s
	defer cancel()
	var res struct {
		Outcome string `json:"outcome"`
	}
	if err := s.adeckJSON(ctx, &res, "session", "queue", "cancel", sendID, "--json"); err != nil || res.Outcome != "cancelled" {
		log.Printf("tower: answer %s not replaced: %q %v", id, res.Outcome, err)
		s.endSwap(id)
		return "", false
	}
	return id, true
}

func (s *server) endSwap(id string) {
	s.towerMu.Lock()
	if it := s.outItemLocked(id); it != nil {
		it.swapping = false
	}
	s.towerMu.Unlock()
	s.kickOutbox()
}

// kickOutbox starts the one worker, or wakes it. It ends when nothing waits.
func (s *server) kickOutbox() {
	s.towerMu.Lock()
	defer s.towerMu.Unlock()
	s.loadOutboxLocked()
	if s.outRunning {
		select {
		case s.outWake <- struct{}{}:
		default:
		}
		return
	}
	if !slices.ContainsFunc(s.outbox, func(it *outItem) bool { return it.State == typedWaiting }) {
		return
	}
	s.outRunning = true
	go func() {
		for {
			wait, more := s.outboxStep()
			if !more {
				return
			}
			select {
			case <-s.outWake:
			case <-time.After(wait):
			}
		}
	}()
}

// outRetry: twice as long after each try, up to a minute.
func (s *server) outRetry(tries int) time.Duration {
	return min(s.outPace<<min(tries, 6), 30*s.outPace)
}

// outboxStep looks at every waiting answer once, oldest first.
func (s *server) outboxStep() (wait time.Duration, more bool) {
	s.towerMu.Lock()
	var ids []string
	for _, it := range s.outbox {
		if it.State == typedWaiting {
			ids = append(ids, it.ID)
		}
	}
	if len(ids) == 0 {
		s.outRunning = false
		s.towerMu.Unlock()
		return 0, false
	}
	s.towerMu.Unlock()
	wait = 30 * s.outPace
	blocked := false
	for _, id := range ids {
		s.towerMu.Lock()
		it := s.outItemLocked(id)
		if it == nil || it.State != typedWaiting {
			s.towerMu.Unlock()
			continue
		}
		x := *it
		due := !x.swapping && time.Now().After(x.next)
		s.towerMu.Unlock()
		switch {
		case !due:
		case x.Void != "" && x.swappable() && s.dropOut(id):
		case x.SendID != "":
			s.followOut(x)
		case blocked: // in order: the one before it has not been typed yet
			s.changeOut(id, func(it *outItem) { it.Why = "it goes after your earlier answer" })
		case x.Handed != 0:
			s.findOut(x)
		default:
			s.handOut(id)
		}
		s.towerMu.Lock()
		if it := s.outItemLocked(id); it != nil && it.State == typedWaiting {
			if !it.typed {
				blocked = true
			}
			if d := time.Until(it.next); it.swapping {
				wait = min(wait, s.outPace) // endSwap or addOut wakes the worker
			} else {
				wait = min(wait, max(d, s.outPace/4))
			}
		}
		s.towerMu.Unlock()
	}
	return wait, true
}

// changeOut changes a waiting answer, saves it, and tells the phones when what it waits for changed.
func (s *server) changeOut(id string, change func(*outItem)) error {
	s.towerMu.Lock()
	it := s.outItemLocked(id)
	if it == nil {
		s.towerMu.Unlock()
		return os.ErrNotExist
	}
	was := *it
	change(it)
	var err error
	if it.Why != was.Why || it.Handed != was.Handed || it.SendID != was.SendID || it.Tries != was.Tries || it.Cancel != was.Cancel {
		err = s.saveOutboxLocked()
	}
	var ev map[string]any
	if told := it.Why + "\x00" + map[bool]string{true: "swap"}[it.swappable()]; it.Why != "" && told != it.told {
		it.told = told
		ev = map[string]any{"type": "tower-reply-waiting", "requestId": it.ID, "ask": it.Ask, "why": it.Why, "at": it.At, "ts": time.Now().Unix()}
		if it.Choice != nil {
			ev["choice"] = waitingChoice{choiceSend: *it.Choice, At: it.At, Why: it.Why, Swap: it.swappable()}
		}
	}
	s.towerMu.Unlock()
	if ev != nil {
		s.hub.publish(ev)
	}
	return err
}

// outAgain: nothing was typed, for certain. It is handed over again later.
func (s *server) outAgain(id, why string) {
	_ = s.changeOut(id, func(it *outItem) {
		it.Handed, it.SendID, it.Cancel, it.queued, it.typed, it.Why = 0, "", false, false, false, why
		it.Tries++
		it.next = time.Now().Add(s.outRetry(it.Tries))
	})
}

// handOut gives one answer to agent-deck's queue. That it is about to is on disk first.
func (s *server) handOut(id string) {
	var msg string
	free, typed := false, false
	if err := s.changeOut(id, func(it *outItem) {
		if it.swapping || it.Void != "" { // since the worker looked
			return
		}
		free, msg, typed, it.Handed = true, it.Msg, it.Typed, time.Now().UnixMilli()
	}); err != nil || !free {
		if free {
			_ = s.changeOut(id, func(it *outItem) {
				it.Handed, it.Why, it.next = 0, "griffin cannot write to its disk", time.Now().Add(s.outRetry(3))
			})
		}
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), outEnqueueFor)
	defer cancel()
	// --no-tag: the text says itself where it comes from. Not the flags of a chat message: those make
	// it typed input, which waits for an empty input line.
	flags := []string{"--queue", "--no-tag"}
	if typed { // his confirmed words from another device do wait for it, so that they never mix with a draft
		flags = append(flags, s.typedSendFlags(ctx)...)
	}
	rec, err := s.enqueue(ctx, s.cfg.towerSession, msg, flags...)
	if err == nil {
		_ = s.changeOut(id, func(it *outItem) { it.SendID, it.queued = rec.SendID, true })
		log.Printf("tower: reply req=%s handed over as %s", id, rec.SendID)
		return
	}
	log.Printf("tower: reply req=%s not handed over: %v", id, err)
	if sendUnknown(err) { // killed or garbled: it can be in the queue all the same
		_ = s.changeOut(id, func(it *outItem) {
			it.Why, it.next = "agent-deck does not answer", time.Now().Add(s.outRetry(1))
		})
		return
	}
	s.outAgain(id, whyWaiting(queuedSend{State: "failed", Reason: err.Error()}))
}

// findOut: agent-deck was started for this answer and nobody heard its id (a restart, or it was
// killed). Its queue is on disk and says whether it is there.
func (s *server) findOut(x outItem) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	later := func(why string) {
		_ = s.changeOut(x.ID, func(it *outItem) { it.Why, it.next = why, time.Now().Add(s.outRetry(3)) })
	}
	var list struct {
		Queue []struct {
			ID         string    `json:"id"`
			EnqueuedAt time.Time `json:"enqueued_at"`
		} `json:"queue"`
	}
	if err := s.adeckJSON(ctx, &list, "session", "queue", "list", s.cfg.towerSession, "--json"); err != nil {
		log.Printf("tower: reply req=%s: %v", x.ID, err)
		later("agent-deck does not answer")
		return
	}
	want := strings.Join(strings.Fields(x.Msg), " ")
	for _, q := range list.Queue {
		if q.EnqueuedAt.Before(time.UnixMilli(x.Handed).Add(-2*time.Second)) || s.outTaken(q.ID) {
			continue
		}
		rec, err := s.sendStatus(ctx, q.ID, false)
		if err != nil {
			later("agent-deck does not answer")
			return
		}
		if strings.Join(strings.Fields(rec.Message), " ") == want {
			_ = s.changeOut(x.ID, func(it *outItem) { it.SendID, it.next = q.ID, time.Time{} })
			log.Printf("tower: reply req=%s found in agent-deck's queue as %s", x.ID, q.ID)
			return
		}
	}
	// The process that was started for it can still be at work, after a restart of this one too.
	if time.Since(time.UnixMilli(x.Handed)) < s.outOrphan {
		later("agent-deck does not answer")
		return
	}
	s.outAgain(x.ID, "agent-deck does not answer")
}

func (s *server) outTaken(sendID string) bool {
	s.towerMu.Lock()
	defer s.towerMu.Unlock()
	return slices.ContainsFunc(s.outbox, func(it *outItem) bool { return it.SendID == sendID })
}

// followOut asks agent-deck where a handed-over answer is.
func (s *server) followOut(x outItem) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	// Not --no-resume: a restart of deck-remote's service takes agent-deck's worker with it, and this
	// starts it again. It never types a second time.
	rec, err := s.sendStatus(ctx, x.SendID, true)
	if errors.Is(err, errSendNotFound) {
		s.settleOut(x, choiceUnknown, "agent-deck no longer knows this answer")
		return
	}
	if err != nil {
		_ = s.changeOut(x.ID, func(it *outItem) { it.next = time.Now().Add(s.outRetry(2)) })
		return
	}
	switch rec.State {
	case "landed":
		s.settleOut(x, choiceSent, "")
	case "failed":
		s.outAgain(x.ID, whyWaiting(rec))
	case "cancelled":
		s.towerMu.Lock()
		it := s.outItemLocked(x.ID)
		ours, swapping := it != nil && it.Cancel, it != nil && it.swapping
		s.towerMu.Unlock()
		if swapping {
			return
		}
		if ours { // for a replacement that did not come
			s.outAgain(x.ID, "")
			return
		}
		s.settleOut(x, choiceFailed, "it was taken out of agent-deck's queue on griffin")
	case "typed", "submitted":
		typedAt := rec.SentAt
		if typedAt.IsZero() {
			typedAt = time.UnixMilli(x.Handed)
		}
		late := time.Since(typedAt) > outProofFor
		if rec.Settled || late {
			if s.seenByTower(ctx, x.SendID) {
				s.settleOut(x, choiceSent, "")
				return
			}
		}
		if late {
			// agent-deck stops looking here. When Claude had confirmed that it took the message, that is
			// delivery, as it was before; else nobody knows.
			if rec.Verdict == "delivered" {
				s.settleOut(x, choiceSent, "")
			} else {
				s.settleOut(x, choiceUnknown, "agent-deck does not know whether it was typed")
			}
			return
		}
		_ = s.changeOut(x.ID, func(it *outItem) {
			it.queued, it.typed, it.Why, it.next = false, true, whyWaiting(rec), time.Now().Add(s.outPace)
			if rec.Settled {
				it.next = time.Now().Add(5 * s.outPace)
			}
		})
	default: // queued, typing
		_ = s.changeOut(x.ID, func(it *outItem) {
			it.queued, it.Why, it.next = rec.State == "queued", whyWaiting(rec), time.Now().Add(s.outPace)
		})
	}
}

// seenByTower looks once more in tower's transcript for a message that agent-deck stopped watching: a
// busy tower takes it in later than the two minutes of that watch. --check-only changes nothing.
func (s *server) seenByTower(ctx context.Context, sendID string) bool {
	var res struct {
		Outcome string `json:"outcome"`
		Reason  string `json:"reason"`
	}
	if err := s.adeckJSON(ctx, &res, "session", "redeliver", sendID, "--request-id", "deck-remote-look", "--check-only", "--json"); err != nil {
		return false
	}
	return res.Outcome == "landed" || res.Outcome == "already_landed" || res.Reason == "content_present"
}

// whyWaiting says for a person what an answer waits for. Never "": he would only read "waiting for tower".
func whyWaiting(rec queuedSend) string {
	r := strings.ToLower(rec.Reason)
	has := func(words ...string) bool {
		return slices.ContainsFunc(words, func(w string) bool { return strings.Contains(r, w) })
	}
	switch {
	case has("not running", "target removed", "no session", "not found"):
		return "tower is not running"
	case has("menu_open", "menu is open"):
		return "a question is open in tower's window"
	case has("composer"):
		return "there is unsent text in tower's window"
	case has("budget exceeded"):
		return "tower's budget is spent"
	case has("busy") || rec.TargetStatus == "running" || rec.TargetStatus == "active" || rec.TargetStatus == "starting":
		return "tower is busy"
	case rec.State == "typed" || rec.State == "submitted":
		return "tower has not read it yet"
	case rec.State == "failed" || rec.Attempts > 0 && rec.State == "queued":
		return "agent-deck cannot hand it over yet"
	case rec.State == "queued":
		return "it is in agent-deck's queue"
	case rec.State == "typing":
		return "it is being typed to tower now"
	}
	return "agent-deck gives no reason"
}

// settleOut records how it ended. The record of the phone is first: after a crash in between, the
// answer is looked up once more and ends the same way.
func (s *server) settleOut(x outItem, state, msg string) {
	s.towerMu.Lock()
	here := s.outWaitingLocked(x.ID)
	s.towerMu.Unlock()
	if !here { // another answer took its place meanwhile
		return
	}
	ev := map[string]any{"type": "tower-reply-result", "requestId": x.ID, "ask": x.Ask, "state": state, "ts": time.Now().Unix()}
	if x.Choice != nil {
		done, err := s.settleChoice(x.Ask, *x.Choice, state, msg)
		if err != nil { // a restart would open the buttons again: it stays here until it can be written down
			_ = s.changeOut(x.ID, func(it *outItem) { it.next = time.Now().Add(s.outRetry(3)) })
			return
		}
		ev["choice"] = done
	} else if x.Hand == "" {
		s.updateTyped(x.ID, func(t *typedReply) bool { t.settle(state, msg); return true })
	}
	if x.Hand != "" { // before it leaves the outbox: after a crash it is looked up once more
		s.handSettled(x.Hand, state, msg)
	}
	s.towerMu.Lock()
	for i, it := range s.outbox {
		if it.ID != x.ID {
			continue
		}
		if state == choiceSent {
			s.outbox = slices.Delete(s.outbox, i, i+1)
		} else {
			it.State, it.Why = state, msg
		}
		_ = s.saveOutboxLocked()
		break
	}
	s.towerMu.Unlock()
	if state == choiceSent {
		log.Printf("tower: reply ask=%s req=%s delivered to %s", x.Ask, x.ID, s.cfg.towerSession)
	} else {
		s.towerUndup(x.Ask, x.Text)
		ev["error"] = msg
		log.Printf("tower: reply ask=%s req=%s %s: %s", x.Ask, x.ID, state, msg)
	}
	s.hub.publish(ev)
	s.notifyTowerSend(x.Ask, state)
}
