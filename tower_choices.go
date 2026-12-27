package main

import (
	"encoding/json"
	"errors"
	"log"
	"os"
	"path/filepath"
	"strings"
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
// The record is dropped from the "blocked" state only when agent-deck says the text never landed.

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
	N     int    `json:"n,omitempty"` // counts the sends for one revision that may have landed: 0, then one more per "Answer again"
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

// nothingLanded reports whether a failed send provably left nothing with tower. The
// outcomes are agent-deck's own safe ones (session_send_queue_cmd.go: notSentDeliveries,
// and a menu_open refused before typing). Everything else may have typed the text, so it
// must not bring the buttons back: a second tap could be a second, different answer.
func nothingLanded(err error) bool {
	var se *sendError
	if !errors.As(err, &se) {
		return false
	}
	switch se.Delivery {
	case "target_busy", "composer_blocked", "acceptance_refused":
		return true
	case "menu_open":
		return strings.Contains(se.Error(), "no keys typed")
	case "":
		// Refused before the send was tried (not running, still busy after the defer
		// timeout): every outcome of an attempted send names its delivery.
		return se.Reported
	}
	return false
}

// The records outlive a restart, so that a deploy between a tap and tower's journal entry
// does not open the buttons again.
func (s *server) choicesPath() string {
	return filepath.Join(stateDir(s.cfg.homeDir), "deck-remote-tower-choices.json")
}

// loadChoicesLocked reads the records once. A send that was under way when the process
// stopped is unknown: its queue died with it, and agent-deck may or may not have run.
func (s *server) loadChoicesLocked() {
	if s.choices != nil {
		return
	}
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
		if c.State == choiceSending {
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
// answer may pass it (its typed form is refused, so its button must stay a way in). A repeat of that
// request finds a newer record, and sends nothing. Caller holds towerMu.
func (s *server) choiceTakenLocked(ask, rev string, after *int) (choiceSend, bool) {
	s.loadChoicesLocked()
	c, found := s.choices[ask]
	if !found || c.Rev != rev || c.State == choiceFailed {
		return choiceSend{}, false
	}
	if after != nil && *after == c.N && c.State != choiceSending {
		return choiceSend{}, false
	}
	return c, true
}

func (s *server) choiceTaken(ask, rev string, after *int) (choiceSend, bool) {
	s.towerMu.Lock()
	defer s.towerMu.Unlock()
	return s.choiceTakenLocked(ask, rev, after)
}

// reserveChoice claims the one send for this ask revision. When it is already taken the existing
// record comes back with ok=false. undo puts back what was there, for a send that was not queued.
func (s *server) reserveChoice(ask, rev, reply string, after *int) (rec choiceSend, undo func(), ok bool) {
	s.towerMu.Lock()
	defer s.towerMu.Unlock()
	if c, taken := s.choiceTakenLocked(ask, rev, after); taken {
		return c, nil, false
	}
	prior, had := s.choices[ask]
	rec = choiceSend{Rev: rev, Reply: reply, State: choiceSending}
	if had && prior.Rev == rev {
		rec.N = prior.N
		if prior.State != choiceFailed { // that one never reached tower: this one takes its place
			rec.N++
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
func (s *server) choiceSends() map[string]choiceSend {
	s.towerMu.Lock()
	defer s.towerMu.Unlock()
	s.loadChoicesLocked()
	out := make(map[string]choiceSend, len(s.choices))
	for k, v := range s.choices {
		out[k] = v
	}
	return out
}
