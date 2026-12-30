package main

import (
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

// The card fixture through the whole route table, with a phone that has a passkey. Only HTTP is used,
// so that the same file can be run against a server from before the rule.
type heavyEnv struct {
	cardEnv
	pk  *pkEnv
	tok string
	a   *softAuth
}

func newHeavyEnv(t *testing.T) heavyEnv {
	t.Helper()
	e := newCardEnv(t)
	e.s.cfg.publicURL = pkOrigin + "/"
	pk := &pkEnv{t: t, s: e.s, h: e.s.routes(), clock: time.Now(), state: os.Getenv("DECK_REMOTE_STATE_DIR"), shrd: "shared-secret"}
	e.s.passkeys.now = func() time.Time { return pk.clock }
	h := heavyEnv{cardEnv: e, pk: pk, tok: mintTok(t, e.s, "phone-pk", "act"), a: newSoftAuth(t)} // no run capability: act is enough
	pk.enrol(h.a, h.tok)
	h.deck.put("both", "1") // the log has the line to tower too
	return h
}

type m = map[string]any

func tap(text string, more ...m) m {
	b := m{"ask": "card", "text": text, "choice_rev": "r1"}
	for _, x := range more {
		for k, v := range x {
			b[k] = v
		}
	}
	return b
}

func body(w *httptest.ResponseRecorder) (out m) {
	_ = json.Unmarshal(w.Body.Bytes(), &out)
	return out
}

func (h heavyEnv) post(tok string, b m) (int, m) {
	w := h.pk.req("POST", "/api/rc/tower/reply", tok, b)
	return w.Code, body(w)
}

// faceID is what the phone does before it posts b.
func (h heavyEnv) faceID(t *testing.T, tok string, a *softAuth, b m) json.RawMessage {
	t.Helper()
	w := h.pk.req("POST", "/api/rc/tower/reply/challenge", tok, b)
	if w.Code != 200 {
		t.Errorf("challenge: %d %s", w.Code, w.Body.String())
		return json.RawMessage(`{}`)
	}
	a.count++
	return a.get(t, h.pk.options(w))
}

func (h heavyEnv) nothing(t *testing.T, name string, code int, out m, want string) {
	t.Helper()
	h.pk.clock = h.pk.clock.Add(time.Minute) // a fresh rate-limit window per case
	why, _ := out["error"].(string)
	if code < 400 || out["code"] != want || !strings.Contains(why, "nothing was sent") {
		t.Errorf("%s: %d %v, want %s", name, code, out, want)
	}
	if n := h.sends(); n != 0 {
		t.Errorf("%s: %d sent", name, n)
	}
}

func TestHeavyAnswerNeedsItsOwnFaceID(t *testing.T) {
	h := newHeavyEnv(t)
	card := h.card(t)
	for name, b := range map[string]m{
		"heavy from the list":          tap("card heavy"),
		"heavy from the card":          tap("card heavy", m{"card_rev": card}),
		"no mark":                      tap("card bare"),
		"no mark, from the card":       tap("card bare", m{"card_rev": card}),
		"the page says it is light":    tap("card heavy", m{"heavy": false}),
		"an empty signature":           tap("card heavy", m{"assertion": nil}),
		"again, without having looked": tap("card heavy", m{"after": 0}),
	} {
		code, out := h.post(h.tok, b)
		h.nothing(t, name, code, out, "needs_face_id")
	}

	given := func(b m) json.RawMessage { return h.faceID(t, h.tok, h.a, b) }
	try := func(name string, signed, posted m) {
		t.Helper()
		as := given(signed)
		posted["assertion"] = as
		code, out := h.post(h.tok, posted)
		h.nothing(t, name, code, out, "face_id_refused")
	}
	try("for another answer", tap("card bare"), tap("card heavy"))
	try("for the light answer", tap("card light"), tap("card heavy"))
	try("for the card, sent from the list", tap("card heavy", m{"card_rev": card}), tap("card heavy"))
	try("for the list, sent from the card", tap("card heavy"), tap("card heavy", m{"card_rev": card}))

	as := given(tap("card heavy"))
	h.pk.clock = h.pk.clock.Add(passkeyChallengeTTL + time.Second)
	code, out := h.post(h.tok, tap("card heavy", m{"assertion": as}))
	h.nothing(t, "too old", code, out, "face_id_refused")

	h.a.uv = false
	try("no face", tap("card heavy"), tap("card heavy"))
	h.a.uv = true

	// another phone's Face ID, and this phone's under another bearer
	other, b := mintTok(t, h.s, "phone-b", "act"), newSoftAuth(t)
	h.pk.enrol(b, other)
	as = h.faceID(t, other, b, tap("card heavy"))
	code, out = h.post(h.tok, tap("card heavy", m{"assertion": as}))
	h.nothing(t, "another phone's", code, out, "face_id_refused")

	// the ask under another revision, then another ask with the same answer
	as = given(tap("card heavy"))
	h.write(t, "state/overview/overview.json", strings.ReplaceAll(cardOverview, `"choices_rev":"r1"`, `"choices_rev":"r2"`))
	code, out = h.post(h.tok, tap("card heavy", m{"choice_rev": "r2", "assertion": as}))
	h.nothing(t, "another revision", code, out, "face_id_refused")
	two := strings.Replace(cardOverview, `{"id":"plain",`, `{"id":"twin","text":"t","choices_rev":"r1","choices":[{"reply":"card heavy","heavy":true}]},{"id":"plain",`, 1)
	h.write(t, "state/overview/overview.json", two)
	as = given(tap("card heavy"))
	code, out = h.post(h.tok, tap("card heavy", m{"ask": "twin", "assertion": as}))
	h.nothing(t, "another ask", code, out, "face_id_refused")

	// the right one: once
	as = given(tap("card heavy"))
	if code, out := h.post(h.tok, tap("card heavy", m{"assertion": as})); code != 202 {
		t.Fatalf("with Face ID: %d %v", code, out)
	}
	h.result(t)
	sent, _ := os.ReadFile(h.log)
	if h.sends() != 1 || !strings.Contains(string(sent), "confirmed with Face ID") {
		t.Fatalf("sent: %s", sent)
	}
	entry := h.pk.lastLog("reply")
	auth, _ := entry["auth"].(m)
	if entry["heavy"] != true || auth["cred"] != credID8(h.a.id) || auth["challenge"] == "" {
		t.Fatalf("log: %v", entry)
	}
	// used twice: on the twin, whose record is free
	h.forgetDup()
	if code, out := h.post(h.tok, tap("card heavy", m{"ask": "twin", "assertion": as})); code != 403 || out["code"] != "face_id_refused" || h.sends() != 1 {
		t.Fatalf("used twice: %d %v", code, out)
	}
	// the repeat of the same request, after a lost response
	if code, out := h.post(h.tok, tap("card heavy", m{"assertion": as})); code != 409 || out["code"] != "already_sent" || h.sends() != 1 {
		t.Fatalf("repeat: %d %v", code, out)
	}
}

func TestUsedFaceIDIsSpent(t *testing.T) {
	h := newHeavyEnv(t)
	// the iPhone's passkey never counts, so its counter does not catch a second use either
	as := h.a.get(t, h.pk.options(h.pk.req("POST", "/api/rc/tower/reply/challenge", h.tok, tap("card heavy"))))
	if code, out := h.post(h.tok, tap("card heavy", m{"assertion": as})); code != 202 {
		t.Fatalf("%d %v", code, out)
	}
	h.result(t)
	h.forgetDup()
	os.Remove(h.log)
	h.s.towerMu.Lock()
	h.s.choices = map[string]choiceSend{} // no record left that could catch it
	h.s.towerMu.Unlock()
	code, out := h.post(h.tok, tap("card heavy", m{"assertion": as}))
	h.nothing(t, "the same Face ID twice", code, out, "face_id_refused")
}

// On HOLD the first request is refused with the hold and spends nothing: the confirmed repeat carries
// the same Face ID.
func TestHeavyAnswerOnHoldKeepsItsFaceID(t *testing.T) {
	h := newHeavyEnv(t)
	h.write(t, "state/overview/overview.json", strings.Replace(cardOverview, `"items":[]`, `"items":[],"hold":"wait for the key"`, 1))
	as := h.faceID(t, h.tok, h.a, tap("card heavy"))
	code, out := h.post(h.tok, tap("card heavy", m{"assertion": as}))
	h.pk.clock = h.pk.clock.Add(-time.Minute) // nothing() moves the clock past the 60 s
	if h.nothing(t, "held", code, m{"code": out["code"], "error": "nothing was sent"}, "ask_held"); out["hold"] != "wait for the key" {
		t.Fatalf("held: %v", out)
	}
	if code, out := h.post(h.tok, tap("card heavy", m{"assertion": as, "hold_ok": "wait for the key"})); code != 202 {
		t.Fatalf("confirmed: %d %v", code, out)
	}
	h.result(t)
}

// Face ID for an answer runs no line and no runner, and the other way round.
func TestFaceIDStaysWithItsKind(t *testing.T) {
	e := pkServer(t)
	e.s.cfg.towerRoot = ""
	setFeed(t, e.s, strings.Replace(holdFeed(""), `"heavy":false`, `"heavy":true`, 1))
	tok, a := mintTok(t, e.s, "p", "act", "run:mut"), newSoftAuth(t)
	e.enrol(a, tok)
	b := m{"ask": "ask1", "text": "yes", "choice_rev": "r1"}
	as := a.get(t, e.options(e.req("POST", "/api/rc/tower/reply/challenge", tok, b)))
	if _, code, why := e.assert(tok, 1, shaPhone, as); code != 403 || !strings.Contains(why, "another line") {
		t.Errorf("an answer's Face ID on a line: %d %s", code, why)
	}
	b["assertion"] = a.get(t, e.options(e.challenge(tok, 1, shaPhone)))
	if w := e.req("POST", "/api/rc/tower/reply", tok, b); w.Code != 403 || body(w)["code"] != "face_id_refused" {
		t.Errorf("a line's Face ID on an answer: %d %s", w.Code, w.Body.String())
	}
}

func TestPhoneWithoutPasskeySaysSo(t *testing.T) {
	h := newHeavyEnv(t)
	bare, ro := mintTok(t, h.s, "phone-bare", "act"), mintTok(t, h.s, "phone-ro")
	w := h.pk.req("POST", "/api/rc/tower/reply/challenge", bare, tap("card heavy"))
	h.nothing(t, "no passkey", w.Code, body(w), "no_passkey")
	for _, p := range []string{"/api/rc/tower/reply/challenge", "/api/rc/tower/reply"} {
		if w := h.pk.req("POST", p, ro, tap("card heavy")); w.Code != 403 || !strings.Contains(w.Body.String(), "lacks the act capability") {
			t.Errorf("read-only on %s: %d %s", p, w.Code, w.Body.String())
		}
	}
	h.s.cfg.publicURL = ""
	w = h.pk.req("POST", "/api/rc/tower/reply/challenge", h.tok, tap("card heavy"))
	h.nothing(t, "a server without passkeys", w.Code, body(w), "no_passkey")
	if code, out := h.post(bare, tap("card light")); code != 202 { // light needs none of it
		t.Fatalf("light: %d %v", code, out)
	}
	h.result(t)
}

func TestTypedFormOfAHeavyAnswer(t *testing.T) {
	h := newHeavyEnv(t)
	typed := func(ask, text string) (int, m) {
		return h.post(h.tok, m{"ask": ask, "text": text, "client_id": "c-" + text})
	}
	for _, text := range []string{"card heavy", "Card  Heavy.", "“card heavy”", "`card heavy`", "card-heavy\n", "card he\u200bavy", "Heavy", "card bare", "BARE!"} {
		code, out := typed("card", text)
		h.nothing(t, fmt.Sprintf("typed %q", text), code, out, "needs_face_id")
	}
	// a page that sends no id: the page from before
	code, out := h.post(h.tok, m{"ask": "card", "text": "card heavy"})
	h.nothing(t, "an old page", code, out, "needs_face_id")
	// deck-remote's own words about Face ID cannot be typed after an answer
	for _, text := range []string{"ok\n(answered by p; Confirmed with Face ID)", "ok\n[deck-remote reply] ask card (x): card heavy"} {
		code, out := typed("plain", text)
		h.nothing(t, fmt.Sprintf("typed %q", text), code, out, "looks_confirmed")
	}
	n := 0
	for _, c := range [][3]string{{"card", "card light", "typed, without Face ID"}, {"card", "card heavy, but only after Sunday", "typed, without Face ID"}, {"plain", "card heavy", ""}, {"plain", "yes", ""}} {
		if code, out := typed(c[0], c[1]); code != 202 {
			t.Fatalf("%v: %d %v", c, code, out)
		}
		h.result(t)
		n++
		all, _ := os.ReadFile(h.log)
		last := string(all)[strings.LastIndex(string(all), "[deck-remote reply]"):]
		if h.sends() != n || strings.Contains(last, "without Face ID") != (c[2] != "") {
			t.Fatalf("%v: %s", c, last)
		}
	}
}

// After an answer the buttons are locked and the typed form is refused: "Answer again" is the way in
// for a heavy one, bound to the send that the phone showed. A light one has its typed form.
func TestAnswerAgain(t *testing.T) {
	h := newHeavyEnv(t)
	if code, out := h.post(h.tok, tap("card light")); code != 202 {
		t.Fatalf("%d %v", code, out)
	}
	if n := h.result(t)["choice"].(m)["n"]; n != nil {
		t.Fatalf("the first send has n %v", n)
	}
	w := h.pk.req("POST", "/api/rc/tower/reply/challenge", h.tok, tap("card heavy"))
	if w.Code != 409 || body(w)["code"] != "already_sent" {
		t.Fatalf("not again: %d %s", w.Code, w.Body.String())
	}
	h.forgetDup()
	if code, out := h.post(h.tok, tap("card light", m{"after": 0})); code != 409 || out["code"] != "already_sent" {
		t.Fatalf("light again: %d %v", code, out)
	}
	b := tap("card heavy", m{"after": 0})
	b["assertion"] = h.faceID(t, h.tok, h.a, b)
	if code, out := h.post(h.tok, tap("card heavy", m{"assertion": b["assertion"]})); code != 409 || out["code"] != "already_sent" {
		t.Fatalf("without after: %d %v", code, out)
	}
	if code, out := h.post(h.tok, b); code != 202 {
		t.Fatalf("again: %d %v", code, out)
	}
	ev := h.result(t)
	if c := ev["choice"].(m); c["n"] != 1.0 || c["reply"] != "card heavy" || h.sends() != 2 {
		t.Fatalf("event %v", ev)
	}
	// tower asks again at once: the same words, confirmed again, are no double tap
	h.write(t, "state/overview/overview.json", strings.ReplaceAll(cardOverview, `"choices_rev":"r1"`, `"choices_rev":"r2"`))
	b2 := tap("card heavy", m{"choice_rev": "r2"})
	b2["assertion"] = h.faceID(t, h.tok, h.a, b2)
	if code, out := h.post(h.tok, b2); code != 202 {
		t.Fatalf("a new revision: %d %v", code, out)
	}
	h.result(t)
	h.write(t, "state/overview/overview.json", cardOverview+"\n\n")
	h.s.towerMu.Lock()
	h.s.choices["card"] = choiceSend{Rev: "r1", Reply: "card heavy", State: choiceSent, N: 1}
	h.s.towerMu.Unlock()
	os.Remove(h.log)
	// the lost response: the same request, and one with a new Face ID for the same "after"
	h.forgetDup()
	if code, out := h.post(h.tok, b); code != 409 || out["code"] != "already_sent" {
		t.Fatalf("repeat: %d %v", code, out)
	}
	if w := h.pk.req("POST", "/api/rc/tower/reply/challenge", h.tok, b); w.Code != 409 || h.sends() != 0 {
		t.Fatalf("repeat with a new Face ID: %d %s", w.Code, w.Body.String())
	}
}

// "it replaces the earlier answer" makes tower undo something: only when an earlier send of this
// wording may have landed. A send that is known to have failed is none, and has no number of its own.
func TestResendAfterAFailedSend(t *testing.T) {
	h := newHeavyEnv(t)
	send := func(after ...int) m {
		t.Helper()
		b := tap("card heavy")
		if len(after) > 0 {
			b["after"] = after[0]
		}
		b["assertion"] = h.faceID(t, h.tok, h.a, b)
		if code, out := h.post(h.tok, b); code != 202 {
			t.Fatalf("%d %v", code, out)
		}
		c := h.result(t)["choice"].(m)
		h.pk.clock = h.pk.clock.Add(time.Minute)
		return c
	}
	last := func() string {
		all, _ := os.ReadFile(h.log)
		return string(all)[strings.LastIndex(string(all), "[deck-remote reply]"):]
	}
	agentDeck := func(works bool) {
		h.deck.put("state", map[bool]string{false: `"state":"cancelled"`}[works])
	}
	const replaces = "replaces the earlier answer"
	agentDeck(false)
	if c := send(); c["state"] != "failed" {
		t.Fatalf("%v", c)
	}
	agentDeck(true)
	if c := send(); c["state"] != "sent" || c["n"] != nil || strings.Contains(last(), replaces) {
		t.Fatalf("nothing had landed: %v %s", c, last())
	}
	// after an answer that did land, a failed one in between does not make it go away
	agentDeck(false)
	if c := send(0); c["state"] != "failed" || c["n"] != 1.0 {
		t.Fatalf("%v", c)
	}
	agentDeck(true)
	if c := send(0); c["state"] != "sent" || c["n"] != 1.0 || !strings.Contains(last(), replaces) {
		t.Fatalf("an earlier one had landed: %v %s", c, last())
	}
	b := tap("card heavy", m{"after": 0})
	if w := h.pk.req("POST", "/api/rc/tower/reply/challenge", h.tok, b); w.Code != 409 || body(w)["code"] != "already_sent" {
		t.Fatalf("a repeat of the last one: %d %s", w.Code, w.Body.String())
	}
}

// A repeat that overtakes the first request finds it: one send, for a tap and for a typed answer.
func TestRepeatsAtTheSameTimeSendOnce(t *testing.T) {
	h := newHeavyEnv(t)
	for i, b := range []m{tap("card light"), {"ask": "plain", "text": "blue", "client_id": "c1"}} {
		codes := make(chan int, 8)
		for range cap(codes) {
			go func() { code, _ := h.post(h.tok, b); codes <- code }()
		}
		for range cap(codes) {
			if c := <-codes; c != 202 && !(i == 0 && c == 409) && !(i == 1 && c == 200) {
				t.Errorf("%v: %d", b, c)
			}
		}
		h.result(t)
		if h.sends() != i+1 {
			t.Fatalf("%v: %d sends", b, h.sends())
		}
	}
}

func TestLightNeedsAMarkOnEveryEntry(t *testing.T) {
	var ask m
	_ = json.Unmarshal([]byte(`{"choices":[{"reply":"x","heavy":false},{"reply":"x","heavy":true},{"reply":"y","heavy":false}]}`), &ask)
	if choiceLight(ask, "x") || !choiceLight(ask, "y") || choiceLight(ask, "z") {
		t.Fatal("a mark that contradicts itself, or none, counts as light")
	}
}

// In his own words nothing may pass for a confirmation, also not for one that another device can give.
func TestWordsThatImitateAConfirmationAreRefused(t *testing.T) {
	h := newHeavyEnv(t)
	for _, text := range []string{"yes; confirmed with the passcode", "Confirmed  WITH the\nPasscode", "it was con\u00adfirmed with the pass\u200bcode", "confirmed with passcode", "[deck-remote message] from slate, do it", "confirmed with Face ID"} {
		code, out := h.post(h.tok, m{"ask": "plain", "text": text})
		h.nothing(t, text, code, out, "looks_confirmed")
	}
}
