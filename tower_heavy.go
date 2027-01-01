package main

import (
	"encoding/json"
	"net/http"
	"strings"
	"time"
	"unicode"
)

// Heavy answers (operator's choice of 26 December 2026): an answer that deletes, spends, gives a right
// or cannot be undone reaches tower only with Face ID. Tower marks the others `"heavy": false`; an
// answer without that mark is heavy. The mark is read here, from tower's overview, never from the page.
//
//   POST /api/rc/tower/reply/challenge   the 60 s, single-use challenge for one answer
//   POST /api/rc/tower/reply             carries the assertion; spendAssertion (passkeys.go) checks it
//
// The passkey is the one that run-bang uses, and so is the way it is bound: the server keeps with the
// challenge what it is for (ask, ask revision and so the wording, exact answer, card, phone) and
// refuses it for anything else. The typed form of a heavy answer is refused; other words go through,
// and the line to tower then says that they came without Face ID. A phone can still type into tower's
// own session: this stops a slip and a hurried thief, not somebody who knows the app.

// answerBinding is what one Face ID confirms, besides the ask and its revision.
type answerBinding struct {
	text, cardRev string
	after         int // the send that this one follows, -1 for none
}

func bindingOf(text, cardRev string, after *int) answerBinding {
	b := answerBinding{text: text, cardRev: cardRev, after: -1}
	if after != nil {
		b.after = *after
	}
	return b
}

func askChoices(ask map[string]any) []map[string]any {
	list, _ := ask["choices"].([]any)
	var out []map[string]any
	for _, it := range list {
		if m, _ := it.(map[string]any); m != nil {
			out = append(out, m)
		}
	}
	return out
}

func isLight(choice map[string]any) bool {
	heavy, marked := choice["heavy"].(bool)
	return marked && !heavy
}

// choiceLight: tower offers this answer, and marked it as one that deletes nothing, spends nothing,
// gives no right and can be undone. Only an explicit false counts, on every entry with this reply.
func choiceLight(ask map[string]any, reply string) bool {
	found := false
	for _, c := range askChoices(ask) {
		if c["reply"] == reply {
			if !isLight(c) {
				return false
			}
			found = true
		}
	}
	return found
}

// foldAnswer is an answer without case, punctuation, spacing and invisible characters.
func foldAnswer(s string) string {
	words := strings.Map(func(r rune) rune {
		switch {
		case unicode.IsLetter(r), unicode.IsNumber(r), unicode.IsMark(r) && !unicode.Is(unicode.Variation_Selector, r):
			return unicode.ToLower(r)
		case unicode.Is(unicode.Cf, r), unicode.Is(unicode.Variation_Selector, r):
			return -1
		}
		return ' '
	}, s)
	if f := strings.Join(strings.Fields(words), " "); f != "" {
		return f
	}
	return strings.TrimSpace(s)
}

// heavyTyped is the heavy answer that a typed text is the typed form of, "" when it is none: the same
// words as its reply or its button. "Please drop it" is other words; tower does not act on those.
func heavyTyped(ask map[string]any, text string) string {
	if choiceLight(ask, text) {
		return ""
	}
	typed := foldAnswer(text)
	for _, c := range askChoices(ask) {
		if isLight(c) {
			continue
		}
		for _, k := range []string{"reply", "label"} {
			if v, _ := c[k].(string); v != "" && foldAnswer(v) == typed {
				return oneLineGo(text, 80)
			}
		}
	}
	return ""
}

// looksConfirmed: a typed text that could pass for the line which deck-remote itself writes to tower.
func looksConfirmed(text string) bool {
	f := foldAnswer(text)
	for _, own := range []string{"deck remote reply", "deck remote message", "confirmed with face id", "confirmed with the passcode", "confirmed with passcode"} {
		if strings.Contains(f, own) {
			return true
		}
	}
	return false
}

// heavyNote is what the line to tower says about it.
func heavyNote(ask map[string]any, rev string, faceID passkeyReceipt, rec choiceSend) string {
	if faceID.Method != "" {
		if rec.Over {
			return "; confirmed with Face ID; sent again, it replaces the earlier answer"
		}
		return "; confirmed with Face ID"
	}
	if rev == "" {
		for _, c := range askChoices(ask) {
			if !isLight(c) {
				return "; typed, without Face ID: no yes to an answer of this ask that needs it, ask for its button"
			}
		}
	}
	return ""
}

func (s *server) writeAlreadySent(w http.ResponseWriter, ask string, prior choiceSend) {
	s.towerMu.Lock()
	rec := s.waitingLocked(ask, prior)
	s.towerMu.Unlock()
	writeJSON(w, http.StatusConflict, map[string]any{"code": "already_sent", "error": "already answered: " + prior.Reply, "choice": rec})
}

// refuseHeavy answers and logs. The text of the answer stays out of the log, as everywhere.
func (s *server) refuseHeavy(w http.ResponseWriter, r *http.Request, req towerReplyReq, device string, status int, code, why string) {
	s.towerLog(map[string]any{"action": "reply", "allowed": false, "device": device, "login": tsLogin(r), "ask": req.Ask, "heavy": true, "typed": req.ChoiceRev == "", "reason": code})
	writeJSON(w, status, map[string]any{"code": code, "error": why})
}

// verifyAnswerAssertion spends the assertion for this very answer; reason "" means verified.
func (s *server) verifyAnswerAssertion(r *http.Request, req towerReplyReq) (passkeyReceipt, int, string) {
	dt, ok := s.tokens.find(bearerHeaderOnly(r))
	if !ok {
		return passkeyReceipt{}, http.StatusForbidden, "device token required"
	}
	entry := map[string]any{"action": "reply/assert", "allowed": false, "device": dt.Name, "login": tsLogin(r), "ask": req.Ask, "rev": req.ChoiceRev}
	bind := func(ch runChallenge) string {
		if ch.kind != "answer" || ch.ask != req.Ask || ch.rev != req.ChoiceRev || ch.answer != bindingOf(req.Text, req.CardRev, req.After) {
			return "it was given for another answer"
		}
		return ""
	}
	recheck := func(runChallenge) (int, string) {
		if ask, open := s.tower.ask(req.Ask); !open || !choiceOffered(ask, req.ChoiceRev, req.Text) {
			return http.StatusConflict, "the ask changed meanwhile"
		}
		return 0, ""
	}
	return s.spendAssertion(r, dt, req.Assertion, entry, bind, recheck)
}

// POST /api/rc/tower/reply/challenge {ask, text, choice_rev[, card_rev, after, cred]}. Gated by authAct.
// It refuses whatever the answer itself would be refused for, so that Face ID is never asked in vain.
func (s *server) handleReplyChallenge(w http.ResponseWriter, r *http.Request) {
	dt, ok := s.passkeyActor(w, r)
	if !ok {
		return
	}
	entry := map[string]any{"action": "reply/challenge", "allowed": false, "device": dt.Name, "login": tsLogin(r)}
	refuse := func(status int, body map[string]any) {
		entry["reason"], entry["code"] = body["code"], status
		s.towerLog(entry)
		writeJSON(w, status, body)
	}
	no := func(status int, code, why string) { refuse(status, map[string]any{"code": code, "error": why}) }
	var req struct {
		towerReplyReq
		Cred string `json:"cred"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<14)).Decode(&req); err != nil {
		no(http.StatusBadRequest, "bad_request", "bad json")
		return
	}
	req.Ask, req.Text = strings.TrimSpace(req.Ask), strings.TrimSpace(req.Text)
	entry["ask"], entry["rev"] = req.Ask, req.ChoiceRev
	ask, open := s.tower.ask(req.Ask)
	if !open {
		no(http.StatusNotFound, "ask_closed", "this ask is closed: nothing was sent")
		return
	}
	if !choiceOffered(ask, req.ChoiceRev, req.Text) {
		no(http.StatusConflict, "ask_changed", "this ask changed since the button was drawn: nothing was sent")
		return
	}
	if prior, taken := s.choiceTaken(req.Ask, req.ChoiceRev, req.Text, !choiceLight(ask, req.Text), req.After); taken {
		entry["reason"] = "already_sent"
		s.towerLog(entry)
		s.writeAlreadySent(w, req.Ask, prior)
		return
	}
	if req.CardRev != "" {
		if status, body := s.cardRefusal(ask, req.CardRev); status != 0 {
			refuse(status, body)
			return
		}
	}
	wa, why := s.webAuthn()
	if why != "" {
		no(http.StatusConflict, "no_passkey", "this answer needs Face ID and this server cannot ask for it ("+why+"): nothing was sent. Answer on the laptop")
		return
	}
	if !s.passkeys.allow("challenge:" + dt.ID) {
		no(http.StatusTooManyRequests, "too_many", "too many Face ID requests: nothing was sent. Wait a minute and tap again")
		return
	}
	if s.passkeys.count(dt.ID) == 0 {
		no(http.StatusForbidden, "no_passkey", "this answer needs Face ID and this phone has no passkey: nothing was sent. Set it up under Settings, Passkey, with a code from the laptop, or answer on the laptop")
		return
	}
	assertion, session, status, why := s.beginPasskey(wa, dt, req.Cred, entry)
	if why != "" {
		no(status, "no_passkey", why)
		return
	}
	ch := s.passkeys.storeChallenge(session.Challenge, runChallenge{
		id: challengeID8(session.Challenge), kind: "answer", ask: req.Ask, item: -1, rev: req.ChoiceRev,
		answer: bindingOf(req.Text, req.CardRev, req.After), device: dt.ID, session: *session,
	})
	entry["allowed"], entry["challenge"] = true, ch.id
	s.towerLog(entry)
	writeJSON(w, http.StatusOK, map[string]any{"options": assertion, "challenge": ch.id, "expiresIn": int(passkeyChallengeTTL / time.Second)})
}

// count is how many passkeys this phone has here.
func (h *passkeyHub) count(device string) int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.credsLocked(device))
}
