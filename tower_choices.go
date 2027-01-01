package main

import (
	"encoding/json"
	"log"
	"os"
	"path/filepath"
	"slices"
	"time"
)

// One-tap answers for tower asks. An ask in the overview may carry `choices`
// ([{reply,label,advice,confirm,heavy}], checked by tower's journal.py) and `choices_rev`, a
// fingerprint of what the operator was asked (tower's overview.py). A tap posts the reply
// over the ordinary reply endpoint with `choice_rev`; the checks here apply only to that
// field; a typed reply is only refused as the typed form of a heavy answer (tower_heavy.go).
//
// One accepted tap per ask revision, and one more per "Answer again" (a heavy answer with its own
// Face ID, tied to the send that the phone showed: choiceTakenLocked). Otherwise a double tap, a
// retry after a lost response, a second phone or a reload all find the record and send nothing.
// The answer itself waits in the outbox (tower_outbox.go).

const (
	choiceSending = "sending" // accepted, queued or being delivered
	choiceSent    = "sent"    // delivered
	choiceUnknown = "unknown" // may or may not have landed: never re-sent by a button
	choiceFailed  = "failed"  // did not land: the buttons come back

	choiceKeep = 30 * 24 * time.Hour // how long a closed ask's record is kept
)

type choiceSend struct {
	Rev   string `json:"rev"`
	Reply string `json:"reply"`
	State string `json:"state"`
	Error string `json:"error,omitempty"`
	N     int    `json:"n,omitempty"`    // counts the answers for one revision: 0, then one more per "Answer again" and per replaced one
	T     int64  `json:"t,omitempty"`    // unix ms, when it was accepted: the newest record counts
	Over  bool   `json:"over,omitempty"` // an earlier one may have reached tower, and this one replaces it
}

// waitingChoice is the record of an answer that waits, as the phone gets it.
type waitingChoice struct {
	choiceSend
	At   int64  `json:"at,omitempty"`   // since when, unix ms
	Why  string `json:"why,omitempty"`  // what for
	Swap bool   `json:"swap,omitempty"` // another answer can still take its place
}

// choiceOffered reports whether the open ask still is the revision the button was drawn
// from and still offers this reply.
func choiceOffered(ask map[string]any, rev, reply string) bool {
	if cur, _ := ask["choices_rev"].(string); cur == "" || cur != rev {
		return false
	}
	list, _ := ask["choices"].([]any)
	for _, it := range list {
		if m, _ := it.(map[string]any); m != nil && m["reply"] == reply {
			return true
		}
	}
	return false
}

// The records outlive a restart, so that a deploy between a tap and tower's journal entry
// does not open the buttons again.
func (s *server) choicesPath() string {
	return filepath.Join(stateDir(s.cfg.homeDir), "deck-remote-tower-choices.json")
}

// loadChoicesLocked reads the records once. An answer in the outbox still goes. One that is under way
// and not there is from a version without an outbox: its queue died with that process, and agent-deck
// may or may not have run.
func (s *server) loadChoicesLocked() {
	if s.choices != nil {
		return
	}
	s.loadOutboxLocked()
	s.choices = map[string]choiceSend{}
	// The outbox is written first: what waits there counts, whatever this file says or lacks.
	defer func() {
		for _, it := range s.outbox {
			if it.State == typedWaiting && it.Choice != nil && it.Choice.T >= s.choices[it.Ask].T {
				s.choices[it.Ask] = *it.Choice
			}
		}
	}()
	b, err := os.ReadFile(s.choicesPath())
	if err != nil {
		return
	}
	if err := json.Unmarshal(b, &s.choices); err != nil || s.choices == nil {
		log.Printf("tower: choice records unreadable: %v", err)
		s.choices = map[string]choiceSend{}
	}
	for k, c := range s.choices {
		if c.State == choiceSending && !slices.ContainsFunc(s.outbox, func(it *outItem) bool {
			return it.State == typedWaiting && it.Choice != nil && it.Ask == k && it.Choice.T >= c.T
		}) { // otherwise that one still goes
			c.State, c.Error = choiceUnknown, "deck-remote restarted while sending"
			s.choices[k] = c
			s.lostSends = append(s.lostSends, lostSend{k, c.State})
		}
	}
}

func (s *server) saveChoicesLocked() error {
	b, err := json.Marshal(s.choices)
	if err == nil {
		tmp := s.choicesPath() + ".tmp"
		if err = os.WriteFile(tmp, b, 0o600); err == nil {
			err = os.Rename(tmp, s.choicesPath())
		}
	}
	if err != nil {
		log.Printf("tower: choice records not saved: %v", err)
	}
	return err
}

// The marks live beside the records: when a sweep first missed each closed ask.
func (s *server) choicesGonePath() string {
	return filepath.Join(stateDir(s.cfg.homeDir), "deck-remote-tower-choices-gone.json")
}

// loadChoicesGoneLocked reads the marks once. An absent file is an empty map.
func (s *server) loadChoicesGoneLocked() {
	if s.choiceGone != nil {
		return
	}
	s.choiceGone = map[string]int64{}
	b, err := os.ReadFile(s.choicesGonePath())
	if err != nil {
		if !os.IsNotExist(err) {
			log.Printf("tower: choice marks unreadable: %v", err)
		}
		return
	}
	if err := json.Unmarshal(b, &s.choiceGone); err != nil || s.choiceGone == nil {
		log.Printf("tower: choice marks unreadable: %v", err)
		s.choiceGone = map[string]int64{}
	}
}

func (s *server) saveChoicesGoneLocked() error {
	b, err := json.Marshal(s.choiceGone)
	if err == nil {
		tmp := s.choicesGonePath() + ".tmp"
		if err = os.WriteFile(tmp, b, 0o600); err == nil {
			err = os.Rename(tmp, s.choicesGonePath())
		}
	}
	if err != nil {
		log.Printf("tower: choice marks not saved: %v", err)
	}
	return err
}

// sweepChoices drops records of asks that have been closed for a month, so that the overview
// stays small. A single miss only marks the record: doubt keeps the buttons shut.
func (s *server) sweepChoices(doc map[string]any, now time.Time) {
	s.towerMu.Lock()
	defer s.towerMu.Unlock()
	s.loadChoicesLocked()
	at, ok := doc["generated_at"].(string)
	if !ok {
		return
	}
	ts, err := time.Parse(time.RFC3339, at)
	if err != nil || now.Sub(ts) > 15*time.Minute {
		return
	}
	waiting, ok := doc["waiting"].([]any)
	if !ok {
		return
	}
	folded, ok := doc["waiting_folded"].([]any)
	if _, present := doc["waiting_folded"]; present && !ok {
		return
	}
	open := map[string]bool{}
	for _, list := range [][]any{waiting, folded} {
		for _, it := range list {
			m, _ := it.(map[string]any)
			if m == nil {
				continue
			}
			if id, _ := m["id"].(string); id != "" {
				open[id] = true
			}
		}
	}
	s.loadChoicesGoneLocked()
	recChanged, markChanged := false, false
	for id, rec := range s.choices {
		if open[id] {
			if _, had := s.choiceGone[id]; had {
				delete(s.choiceGone, id)
				markChanged = true
			}
			continue
		}
		if rec.State == choiceSending { // under way: no mark, never dropped
			continue
		}
		mark, marked := s.choiceGone[id]
		if !marked {
			s.choiceGone[id] = now.UnixMilli()
			markChanged = true
			continue
		}
		if now.Sub(time.UnixMilli(mark)) >= choiceKeep {
			delete(s.choices, id)
			delete(s.choiceGone, id)
			recChanged, markChanged = true, true
		}
	}
	for id := range s.choiceGone {
		if _, found := s.choices[id]; !found {
			delete(s.choiceGone, id)
			markChanged = true
		}
	}
	if recChanged {
		_ = s.saveChoicesLocked()
	}
	if markChanged {
		_ = s.saveChoicesGoneLocked()
	}
}

// choiceTaken finds the record that keeps this ask revision from being answered. after is the N of
// the record that the phone had in front of it when the operator chose to answer again; only a heavy
// answer may pass it (its typed form is refused, so its button must stay a way in). While the answer
// waits and nothing of it was typed, any other answer may: it takes its place. A repeat of that
// request finds a newer record, and sends nothing. Caller holds towerMu.
func (s *server) choiceTakenLocked(ask, rev, reply string, heavy bool, after *int) (choiceSend, bool) {
	s.loadChoicesLocked()
	c, found := s.choices[ask]
	if !found || c.Rev != rev || c.State == choiceFailed {
		return choiceSend{}, false
	}
	if after != nil && *after == c.N {
		if c.State == choiceSending {
			it := s.outChoiceLocked(ask, c)
			return c, reply == c.Reply || it == nil || !(it.swapping || it.swappable())
		}
		return c, !heavy
	}
	return c, true
}

func (s *server) choiceTaken(ask, rev, reply string, heavy bool, after *int) (choiceSend, bool) {
	s.towerMu.Lock()
	defer s.towerMu.Unlock()
	return s.choiceTakenLocked(ask, rev, reply, heavy, after)
}

// choiceWaiting is the answer to this revision that has not reached tower yet, if there is one.
func (s *server) choiceWaiting(ask, rev string) (choiceSend, bool) {
	s.towerMu.Lock()
	defer s.towerMu.Unlock()
	s.loadChoicesLocked()
	c, found := s.choices[ask]
	return c, found && c.Rev == rev && c.State == choiceSending
}

// reserveChoice claims the one send for this ask revision. When it is already taken the existing
// record comes back with ok=false. undo puts back what was there, for a send that was not queued.
func (s *server) reserveChoice(ask, rev, reply string, heavy bool, after *int) (rec choiceSend, undo func(), ok bool) {
	s.towerMu.Lock()
	defer s.towerMu.Unlock()
	if c, taken := s.choiceTakenLocked(ask, rev, reply, heavy, after); taken {
		return c, nil, false
	}
	prior, had := s.choices[ask]
	rec = choiceSend{Rev: rev, Reply: reply, State: choiceSending, T: max(time.Now().UnixMilli(), prior.T+1)}
	if had && prior.Rev == rev {
		rec.N, rec.Over = prior.N, prior.Over
		if prior.State != choiceFailed { // that one never reached tower: this one takes its place
			rec.N++
			rec.Over = prior.Over || prior.State != choiceSending // a replaced one was not typed either
		}
	}
	s.choices[ask] = rec // on disk after the outbox has it (keepChoices)
	return rec, func() {
		s.towerMu.Lock()
		defer s.towerMu.Unlock()
		if s.choices[ask] != rec {
			return
		}
		delete(s.choices, ask)
		if had {
			s.choices[ask] = prior
		}
	}, true
}

// keepChoices writes the reservation down. When that fails the outbox still has it.
func (s *server) keepChoices() {
	s.towerMu.Lock()
	defer s.towerMu.Unlock()
	_ = s.saveChoicesLocked()
}

// settleChoice records how the reserved send ended, and returns the record. A newer reservation is
// left alone.
func (s *server) settleChoice(ask string, rec choiceSend, state, msg string) (choiceSend, error) {
	s.towerMu.Lock()
	defer s.towerMu.Unlock()
	done := rec
	done.State, done.Error = state, msg
	if c := s.choices[ask]; c == rec || c == done {
		s.choices[ask] = done
		return done, s.saveChoicesLocked()
	}
	return done, nil
}

// waitingLocked is the record as the phone gets it: with what a waiting one waits for.
func (s *server) waitingLocked(ask string, rec choiceSend) waitingChoice {
	if rec.State == choiceSending {
		if it := s.outChoiceLocked(ask, rec); it != nil {
			return waitingChoice{rec, it.At, it.Why, it.swappable()}
		}
	}
	return waitingChoice{choiceSend: rec}
}

// choiceSends is the snapshot GET /api/rc/tower carries; its presence also tells the page
// that this server checks taps.
func (s *server) choiceSends() map[string]waitingChoice {
	s.towerMu.Lock()
	defer s.towerMu.Unlock()
	s.loadChoicesLocked()
	out := make(map[string]waitingChoice, len(s.choices))
	for k, v := range s.choices {
		out[k] = s.waitingLocked(k, v)
	}
	return out
}
