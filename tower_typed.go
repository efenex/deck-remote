package main

import (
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
	Started bool   `json:"started,omitempty"` // handed to agent-deck: no longer certain that nothing was sent
}

func (s *server) typedPath() string {
	return filepath.Join(stateDir(s.cfg.homeDir), "deck-remote-tower-replies.json")
}

// loadTypedLocked reads the records once. The queue died with the process that wrote them:
// what was not handed over yet did not go out, of the rest nobody knows.
func (s *server) loadTypedLocked() {
	if s.typed != nil {
		return
	}
	s.typed = []typedReply{}
	b, err := os.ReadFile(s.typedPath())
	if err != nil {
		return
	}
	if err := json.Unmarshal(b, &s.typed); err != nil || s.typed == nil {
		log.Printf("tower: typed answers unreadable: %v", err)
		s.typed = []typedReply{}
	}
	for i := range s.typed {
		if r := &s.typed[i]; r.State == typedWaiting {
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
		if client != "" && r.Ask == ask && r.Text == text && (r.Client == client || r.State == typedWaiting) {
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
		if !act {
			r.Text, r.Error, r.Client = "", "", ""
		}
		out[i] = r
	}
	return out
}

// lostSend is an answer that a restart left without a verdict.
type lostSend struct{ ask, state string }

// resumeTowerSends runs once at start: answers that were under way when the process stopped
// get their verdict now, with a notice, not when somebody happens to look.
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
	if state == choiceUnknown {
		p.Body = fmt.Sprintf("It is not certain that tower has your answer to ask %s. Check before you send it again.", ask)
		p.wire = "An answer to tower is not confirmed"
	}
	s.push.send(p)
}
