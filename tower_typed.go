package main

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"slices"
	"time"
)

// Typed answers to tower asks, on disk until tower has them. The phone keeps its draft until
// the state is "sent"; the states are those of the answer buttons (tower_choices.go), with
// "waiting" for accepted but not delivered. The text goes back only to a token with act.

const (
	typedWaiting = "waiting"
	typedKeep    = 50                 // records on disk
	typedSentFor = 24 * time.Hour     // a delivered answer stays for a phone that was away
	typedLostFor = 7 * 24 * time.Hour // as long as the page keeps a draft
)

type typedReply struct {
	ID      string `json:"id"`               // request id
	Client  string `json:"client,omitempty"` // made by the page for one answer: a repeat is not sent twice
	Ask     string `json:"ask"`
	Text    string `json:"text,omitempty"`
	State   string `json:"state"`
	Error   string `json:"error,omitempty"`
	At      int64  `json:"at"`                // unix ms
	Started bool   `json:"started,omitempty"` // when the outbox does not have it, nobody can say that it was not sent
	Sum     string `json:"sum,omitempty"`     // of the text, once tower has it: the text itself goes
	Why     string `json:"why,omitempty"`     // for the phone, never on disk: what a waiting one waits for
}

func textSum(text string) string { return fmt.Sprintf("%x", sha256.Sum256([]byte(text))) }

func (r *typedReply) settle(state, msg string) {
	r.State, r.Error = state, msg
	if state == choiceSent && r.Text != "" { // not a second time, after a crash
		r.Text, r.Sum = "", textSum(r.Text)
	}
}

func (r *typedReply) says(text string) bool {
	return r.Text == text || r.Sum != "" && r.Sum == textSum(text)
}

func (s *server) typedPath() string {
	return filepath.Join(stateDir(s.cfg.homeDir), "deck-remote-tower-replies.json")
}

// loadTypedLocked reads the records once. An answer in the outbox still goes. One that waits and is
// not there is from a version without an outbox, or the outbox could not be read: what was certainly
// not handed over did not go out, of the rest nobody knows.
func (s *server) loadTypedLocked() {
	if s.typed != nil {
		return
	}
	s.loadOutboxLocked()
	s.typed = []typedReply{}
	// what waits in the outbox counts, also when this file lacks it
	defer func() {
		for _, it := range s.outbox {
			if it.State == typedWaiting && it.Choice == nil && it.Hand == "" && !slices.ContainsFunc(s.typed, func(r typedReply) bool { return r.ID == it.ID }) {
				s.typed = append(s.typed, typedReply{ID: it.ID, Client: it.Client, Ask: it.Ask, Text: it.Text, State: typedWaiting, At: it.At, Started: true})
			}
		}
	}()
	b, err := os.ReadFile(s.typedPath())
	if err != nil {
		return
	}
	if err := json.Unmarshal(b, &s.typed); err != nil || s.typed == nil {
		log.Printf("tower: typed answers unreadable: %v", err)
		s.typed = []typedReply{}
	}
	for i := range s.typed {
		if r := &s.typed[i]; r.State == typedWaiting && !s.outWaitingLocked(r.ID) {
			r.State, r.Error = choiceFailed, "deck-remote restarted before it was sent"
			if r.Started {
				r.State, r.Error = choiceUnknown, "deck-remote restarted while sending"
			}
			s.lostSends = append(s.lostSends, lostSend{r.Ask, r.State})
		}
	}
}

func (s *server) saveTypedLocked() error {
	b, err := json.Marshal(s.typed)
	if err == nil {
		tmp := s.typedPath() + ".tmp"
		if err = os.WriteFile(tmp, b, 0o600); err == nil {
			err = os.Rename(tmp, s.typedPath())
		}
	}
	if err != nil {
		log.Printf("tower: typed answers not saved: %v", err)
	}
	return err
}

// priorTyped finds the answer this request repeats: the same one from the same page, or the
// same text for the same ask while the first still waits. A page without ids has the 10 s window.
func (s *server) priorTyped(client, ask, text string) (typedReply, bool) {
	s.towerMu.Lock()
	defer s.towerMu.Unlock()
	s.loadTypedLocked()
	for _, r := range s.typed {
		if client != "" && r.Ask == ask && r.says(text) && (r.Client == client || r.State == typedWaiting) {
			return r, true
		}
	}
	return typedReply{}, false
}

// addTyped stores an answer before anything is sent. It replaces older answers to the same
// ask that did not arrive.
func (s *server) addTyped(r typedReply) error {
	s.towerMu.Lock()
	defer s.towerMu.Unlock()
	s.loadTypedLocked()
	old, now := s.typed, time.Now()
	s.typed = []typedReply{}
	for _, x := range old {
		age := now.Sub(time.UnixMilli(x.At))
		if x.State != typedWaiting && (x.State != choiceSent && x.Ask == r.Ask || x.State == choiceSent && age > typedSentFor || age > typedLostFor) {
			continue
		}
		s.typed = append(s.typed, x)
	}
	s.typed = append(s.typed, r)
	for i := 0; len(s.typed) > typedKeep && i < len(s.typed); {
		if s.typed[i].State == typedWaiting {
			i++
			continue
		}
		s.typed = slices.Delete(s.typed, i, i+1)
	}
	if err := s.saveTypedLocked(); err != nil {
		s.typed = old
		return err
	}
	return nil
}

// updateTyped changes the record with this id; change answers false to drop it.
func (s *server) updateTyped(id string, change func(*typedReply) bool) {
	s.towerMu.Lock()
	defer s.towerMu.Unlock()
	for i := range s.typed {
		if s.typed[i].ID == id {
			if !change(&s.typed[i]) {
				s.typed = slices.Delete(s.typed, i, i+1)
			}
			_ = s.saveTypedLocked()
			return
		}
	}
}

// typedSends is what GET /api/rc/tower carries, oldest first.
func (s *server) typedSends(act bool) []typedReply {
	s.towerMu.Lock()
	defer s.towerMu.Unlock()
	s.loadTypedLocked()
	out := make([]typedReply, len(s.typed))
	for i, r := range s.typed {
		if it := s.outItemLocked(r.ID); it != nil && r.State == typedWaiting {
			r.Why = it.Why
		}
		r.Sum = ""
		if !act {
			r.Text, r.Error, r.Client = "", "", ""
		}
		out[i] = r
	}
	return out
}

// lostSend is an answer that a restart left without a verdict.
type lostSend struct{ ask, state string }

// resumeTowerSends runs once at start: the answers that wait go on, and those of which a version
// without an outbox left no trace get their verdict now, with a notice, not when somebody looks.
func (s *server) resumeTowerSends() {
	if s.tower == nil {
		return
	}
	s.towerMu.Lock()
	s.loadTypedLocked()
	s.loadChoicesLocked()
	lost := s.lostSends
	s.lostSends = nil
	if len(lost) > 0 {
		_ = s.saveTypedLocked()
		s.saveChoicesLocked()
	}
	s.towerMu.Unlock()
	s.kickOutbox()
	for _, l := range lost {
		s.notifyTowerSend(l.ask, l.state)
	}
}

// notifyTowerSend pushes an answer that did not arrive, or may not have. The push service
// gets fixed words only.
func (s *server) notifyTowerSend(ask, state string) {
	if s.push == nil || state != choiceFailed && state != choiceUnknown {
		return
	}
	p := pushPayload{Title: "Tower", Kind: "tower",
		Body: fmt.Sprintf("Your answer to ask %s did not reach tower. Open the Tower tab to send it again.", ask),
		wire: "An answer to tower was not delivered"}
	if ask == "" {
		p.Body = "Your message to tower did not arrive, or that is not certain. Ask tower before you send it again."
	} else if state == choiceUnknown {
		p.Body = fmt.Sprintf("It is not certain that tower has your answer to ask %s. Check before you send it again.", ask)
		p.wire = "An answer to tower is not confirmed"
	}
	s.push.send(p)
}
