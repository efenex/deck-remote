package main

import (
	"encoding/json"
	"log"
	"os"
	"path/filepath"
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
)

type choiceSend struct {
	Rev   string `json:"rev"`
	Reply string `json:"reply"`
	State string `json:"state"`
	Error string `json:"error,omitempty"`
	N     int    `json:"n,omitempty"`    // counts the answers for one revision: 0, then one more per "Answer again" and per replaced one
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
	b, err := os.ReadFile(s.choicesPath())
	if err != nil {
		return
	}
	if err := json.Unmarshal(b, &s.choices); err != nil || s.choices == nil {
		log.Printf("tower: choice records unreadable: %v", err)
		s.choices = map[string]choiceSend{}
	}
	for k, c := range s.choices {
		if c.State == choiceSending && s.outChoiceLocked(k, c) == nil { // otherwise it still goes
			c.State, c.Error = choiceUnknown, "deck-remote restarted while sending"
			s.choices[k] = c
			s.lostSends = append(s.lostSends, lostSend{k, c.State})
		}
	}
}

func (s *server) saveChoicesLocked() {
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
	rec = choiceSend{Rev: rev, Reply: reply, State: choiceSending}
	if had && prior.Rev == rev {
		rec.N, rec.Over = prior.N, prior.Over
		if prior.State != choiceFailed { // that one never reached tower: this one takes its place
			rec.N++
			rec.Over = prior.Over || prior.State != choiceSending // a replaced one was not typed either
		}
	}
	s.choices[ask] = rec
	s.saveChoicesLocked()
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
		s.saveChoicesLocked()
	}, true
}

// settleChoice records how the reserved send ended, and returns the record. A newer reservation is
// left alone.
func (s *server) settleChoice(ask string, rec choiceSend, state, msg string) choiceSend {
	s.towerMu.Lock()
	defer s.towerMu.Unlock()
	done := rec
	done.State, done.Error = state, msg
	if s.choices[ask] == rec {
		s.choices[ask] = done
		s.saveChoicesLocked()
	}
	return done
}

// choiceSends is the snapshot GET /api/rc/tower carries; its presence also tells the page
// that this server checks taps.
func (s *server) choiceSends() map[string]waitingChoice {
	s.towerMu.Lock()
	defer s.towerMu.Unlock()
	s.loadChoicesLocked()
	out := make(map[string]waitingChoice, len(s.choices))
	for k, v := range s.choices {
		out[k] = waitingChoice{choiceSend: v}
		if v.State != choiceSending {
			continue
		}
		if it := s.outChoiceLocked(k, v); it != nil {
			out[k] = waitingChoice{v, it.At, it.Why, it.swappable()}
		}
	}
	return out
}
