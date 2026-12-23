package main

// One-tap answers for tower asks. An ask in the overview may carry `choices`
// ([{reply,label,advice,confirm}], checked by tower's journal.py) and `choices_rev`, a
// fingerprint of what the operator was asked (tower's overview.py). A tap posts the reply
// over the ordinary reply endpoint with `choice_rev`; the checks here apply only to that
// field, so a typed reply behaves as it always has.
//
// One accepted tap per ask revision: a double tap, a retry after a lost response, a second
// phone or a reload all find the record and send nothing. The record is dropped from the
// "blocked" state only when agent-deck says the text never landed.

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

// reserveChoice claims the one send for this ask revision. When it is already taken the
// existing record comes back with ok=false.
func (s *server) reserveChoice(ask, rev, reply string) (prior choiceSend, ok bool) {
	s.towerMu.Lock()
	defer s.towerMu.Unlock()
	if c, found := s.choices[ask]; found && c.Rev == rev && c.State != choiceFailed {
		return c, false
	}
	if s.choices == nil {
		s.choices = map[string]choiceSend{}
	}
	s.choices[ask] = choiceSend{Rev: rev, Reply: reply, State: choiceSending}
	return choiceSend{}, true
}

// settleChoice records how the reserved send ended. A newer reservation for a changed ask
// is left alone.
func (s *server) settleChoice(ask, rev, reply, state, msg string) {
	s.towerMu.Lock()
	defer s.towerMu.Unlock()
	if c, found := s.choices[ask]; found && c.Rev == rev && c.Reply == reply {
		s.choices[ask] = choiceSend{Rev: rev, Reply: reply, State: state, Error: msg}
	}
}

// releaseChoice forgets a reservation for which nothing was queued.
func (s *server) releaseChoice(ask, rev string) {
	s.towerMu.Lock()
	defer s.towerMu.Unlock()
	if c, found := s.choices[ask]; found && c.Rev == rev {
		delete(s.choices, ask)
	}
}

// choiceSends is the snapshot GET /api/rc/tower carries; its presence also tells the page
// that this server checks taps.
func (s *server) choiceSends() map[string]choiceSend {
	s.towerMu.Lock()
	defer s.towerMu.Unlock()
	out := make(map[string]choiceSend, len(s.choices))
	for k, v := range s.choices {
		out[k] = v
	}
	return out
}
