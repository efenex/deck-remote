package main

import (
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base32"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
)

// Answers from another device of the operator: a tablet that shows tower's questions and has no
// Face ID. A program on this machine fetches them from the device, and hands them in here with a token
// that has only the right to do that. It is believed in nothing: what an answer needs is read here, in
// tower's overview, at the moment that it counts.
//
//	POST /api/rc/handin/{state,answer,back,key,lost}      the token's: authHandin
//	GET  /api/rc/tower/handin                             what waits for the operator's face, for his phone: authAct
//	POST /api/rc/tower/handin/challenge {id, fp}          Face ID for exactly one of those
//	POST /api/rc/tower/handin/confirm   {id, fp, assertion | drop}
//
// Three weights. A button marked `"heavy": false` goes at once. One marked `"passcode": true` goes when
// the answer is signed with the device's key, which only its passcode opens. Every other button waits
// here for his face. His own words go as he chose: plain (then the line to tower says that they are no
// yes to anything heavy), signed, or after his face.
//
// The device's public key is let in by Face ID only, never by the token. `lost` takes it out, with all
// that waits, and from then on nothing of that device is taken until another key is offered.
//
// Every refusal of one answer is an answer (200, state "no"), never an error: an error would make the
// caller try again, and hold up what comes behind it.

const (
	handinFile    = "deck-remote-handin.json"
	handinLive    = 24 * time.Hour      // an answer that waits for his face counts no longer than this
	handinKeep    = 14 * 24 * time.Hour // its number is known for longer than it can come again, or be asked about (7 days)
	handinMax     = 4000                // bytes, as on the device
	handinWaiting = 40                  // for his face, at once
	handinKnown   = 5000                // numbers
	handinSettle  = 5 * time.Second     // so long taking back waits for agent-deck's reply about it
)

const (
	handFace  = "face"  // waits for his phone
	handTower = "tower" // accepted, on its way to tower
	handSent  = "sent"
	handNo    = "no"    // and that is certain: tower does not get it
	handQuiet = "quiet" // nobody knows: tower may have it
)

type handSlip struct {
	V    int    `json:"v"`
	N    string `json:"n"`
	Kind string `json:"kind"` // button | words
	How  string `json:"how"`  // "" | passcode | face
	Ask  string `json:"ask"`  // "" = to tower, without a question
	Card string `json:"card"` // the version of the question that he read (tower_card.go)
	Text string `json:"text"`
	At   int64  `json:"at"` // the device's clock: shown, never trusted
	Sig  string `json:"sig,omitempty"`
}

type handAnswer struct {
	handSlip
	Device string `json:"device"`
	Until  int64  `json:"until"`
	Got    int64  `json:"got"`
	State  string `json:"state"`
	Why    string `json:"why,omitempty"`
}

type handKey struct {
	Pub   string `json:"pub"`
	Sign  string `json:"sign"`
	State string `json:"state"` // waits (for his face) | in | no (he threw the question away)
	Asked int64  `json:"asked"`
}

type handDevice struct {
	Lost bool     `json:"lost,omitempty"`
	Key  *handKey `json:"key,omitempty"`
}

type handStore struct {
	mu      sync.Mutex // the innermost lock: nothing else is locked while it is held
	path    string
	bad     error // the file cannot be read: nothing is taken
	loaded  bool
	Devices map[string]*handDevice `json:"devices"`
	Answers map[string]*handAnswer `json:"answers"`
}

var (
	handDeviceRe = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,31}$`)
	handNumberRe = regexp.MustCompile(`^[0-9a-f]{32}$`)
	handPubRe    = regexp.MustCompile(`^age1[0-9a-z]{58}$`)
	handSignRe   = regexp.MustCompile(`^[0-9a-f]{64}$`)
	handAskRe    = regexp.MustCompile(`^[A-Za-z0-9:._-]{1,120}$`)
	// The signs that do not go along: the same rule as on the device.
	handStrangeRe = regexp.MustCompile(`[^\n\x20-\x7e\x{a1}-\x{ac}\x{ae}-\x{24f}\x{1e00}-\x{1eff}\x{2010}-\x{2015}\x{2018}-\x{201f}\x{2022}\x{2026}\x{20ac}\x{2190}-\x{2193}]`)
)

// signed is what the device's key signs: each field with its length before it.
func (a handSlip) signed(device, sign string) []byte {
	b := []byte("tower-answer/v1\n")
	for _, f := range []string{device, sign, a.N, a.Kind, a.How, a.Ask, a.Card, a.Text, fmt.Sprint(a.At)} {
		b = fmt.Appendf(b, "%d:%s\n", len(f), f)
	}
	return b
}

// handCode is the twelve signs over both public keys, as the device shows them.
func handCode(pub, sign string) string {
	sum := sha256.Sum256([]byte("tower-tablet/v2\n" + pub + "\n" + sign))
	c := base32.StdEncoding.EncodeToString(sum[:])[:12]
	return c[:4] + " " + c[4:8] + " " + c[8:]
}

func (h *handStore) loadLocked() error {
	if h.loaded {
		return h.bad
	}
	h.loaded, h.Devices, h.Answers = true, map[string]*handDevice{}, map[string]*handAnswer{}
	b, err := os.ReadFile(h.path)
	if os.IsNotExist(err) {
		return nil
	}
	if err == nil {
		err = json.Unmarshal(b, h)
	}
	for k, d := range h.Devices {
		if d == nil {
			delete(h.Devices, k)
		}
	}
	for k, a := range h.Answers {
		if a == nil {
			delete(h.Answers, k)
		}
	}
	if err != nil || h.Devices == nil || h.Answers == nil { // without its numbers one could come twice
		h.bad = fmt.Errorf("the record of handed-in answers is unreadable")
		log.Printf("handin: %v: %v", h.bad, err)
	}
	return h.bad
}

func (h *handStore) saveLocked() error {
	for n, a := range h.Answers {
		if a.State == handSent || a.State == handNo || a.State == handQuiet {
			a.Text = "" // his words stay here no longer than they must
			if time.Since(time.Unix(a.Got, 0)) > handinKeep {
				delete(h.Answers, n)
			}
		}
	}
	b, err := json.Marshal(h)
	if err == nil {
		err = writeFile0600(h.path, b)
	}
	if err != nil {
		log.Printf("handin: not saved: %v", err)
	}
	return err
}

// end records how an answer ended; false: it had ended already, or is not known.
func (h *handStore) end(n, state, why string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.loadLocked() != nil {
		return
	}
	if a := h.Answers[n]; a != nil {
		a.State, a.Why = state, why
		_ = h.saveLocked()
	}
}

func (h *handStore) get(n string) (handAnswer, bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.loadLocked() != nil || h.Answers[n] == nil {
		return handAnswer{}, false
	}
	return *h.Answers[n], true
}

// --- the token's side ---------------------------------------------------------------

// capHandin lets a token hand in what a device brought, and nothing else: auth refuses it everywhere.
const capHandin = "handin"

// authHandin: a header bearer with that right, from this machine itself.
func (s *server) authHandin(next http.HandlerFunc) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		dt, ok := s.tokens.find(bearerHeaderOnly(r))
		reason := localClient(r)
		if !ok || !dt.hasCap(capHandin) {
			reason = "a device token with the handin right is required"
		}
		if reason != "" {
			s.towerLog(map[string]any{"action": r.URL.Path, "allowed": false, "device": dt.Name, "login": tsLogin(r), "reason": reason})
			httpError(w, http.StatusForbidden, reason)
			return
		}
		if s.tower == nil {
			httpError(w, http.StatusNotFound, "tower overview not configured")
			return
		}
		next(w, r)
	})
}

func handBody(w http.ResponseWriter, r *http.Request, into any, device *string) bool {
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(into) != nil || !handDeviceRe.MatchString(*device) {
		httpError(w, http.StatusBadRequest, "a request of a form that this server does not know")
		return false
	}
	return true
}

func handSays(w http.ResponseWriter, state, why string) {
	writeJSON(w, http.StatusOK, map[string]any{"state": state, "why": why})
}

// POST /api/rc/handin/state {tablet, numbers} → {cards, answers, key}
func (s *server) handleHandState(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Device  string   `json:"tablet"`
		Numbers []string `json:"numbers"`
	}
	if !handBody(w, r, &req, &req.Device) {
		return
	}
	doc, _, _, err := s.tower.load()
	if err != nil {
		httpError(w, http.StatusServiceUnavailable, "the overview is unreadable")
		return
	}
	cards := map[string]string{}
	for _, key := range []string{"waiting", "waiting_folded"} {
		items, _ := doc[key].([]any)
		for _, it := range items {
			ask, _ := it.(map[string]any)
			id, _ := ask["id"].(string)
			if !handAskRe.MatchString(id) || cards[id] != "" {
				continue
			}
			if c, err := s.buildCard(ask); err == nil {
				cards[id] = c.Rev
			}
		}
	}
	s.sweepHandin()
	h := s.hand
	h.mu.Lock()
	defer h.mu.Unlock()
	if err := h.loadLocked(); err != nil {
		httpError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	answers := map[string]any{}
	for _, n := range req.Numbers {
		if a := h.Answers[n]; a != nil && a.Device == req.Device {
			answers[n] = map[string]string{"state": a.State, "why": a.Why}
		}
	}
	key := "none"
	if d := h.Devices[req.Device]; d != nil && !d.Lost && d.Key != nil {
		key = d.Key.State
	}
	writeJSON(w, http.StatusOK, map[string]any{"cards": cards, "answers": answers, "key": key})
}

// POST /api/rc/handin/key {tablet, pub, sign, code}: it waits until his face lets it in.
func (s *server) handleHandKey(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Device          string `json:"tablet"`
		Pub, Sign, Code string
	}
	if !handBody(w, r, &req, &req.Device) {
		return
	}
	entry := map[string]any{"action": "handin/key", "allowed": false, "device": req.Device}
	no := func(code int, why string) {
		entry["reason"] = why
		s.towerLog(entry)
		httpError(w, code, why)
	}
	if !handPubRe.MatchString(req.Pub) || !handSignRe.MatchString(req.Sign) || handCode(req.Pub, req.Sign) != req.Code {
		no(http.StatusBadRequest, "the keys and the code do not belong together")
		return
	}
	entry["code"] = req.Code
	h := s.hand
	h.mu.Lock()
	err := h.loadLocked()
	d := h.Devices[req.Device]
	fresh := d == nil || d.Lost || d.Key == nil
	if err == nil && fresh {
		h.Devices[req.Device] = &handDevice{Key: &handKey{Pub: req.Pub, Sign: req.Sign, State: "waits", Asked: time.Now().Unix()}}
		if err = h.saveLocked(); err != nil {
			if delete(h.Devices, req.Device); d != nil {
				h.Devices[req.Device] = d
			}
		}
	}
	same := !fresh && d.Key.Pub == req.Pub && d.Key.Sign == req.Sign
	h.mu.Unlock()
	switch {
	case err != nil:
		no(http.StatusServiceUnavailable, "the key could not be written down")
	case !fresh && !same: // one pair for one pairing: the old one goes out by "lost" only
		no(http.StatusConflict, "this device has another key here")
	default:
		if fresh {
			entry["allowed"] = true
			s.towerLog(entry)
			s.notifyHandin("key:"+req.Device, "Your tablet asks to confirm answers with its passcode. Compare the twelve signs, then let it in with Face ID.")
		}
		writeJSON(w, http.StatusOK, map[string]any{})
	}
}

// POST /api/rc/handin/lost {tablet}: the key is out and nothing of this device counts, before anything
// else is tried. What waits in the queue is taken back; what tower has, it has.
func (s *server) handleHandLost(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Device string `json:"tablet"`
	}
	if !handBody(w, r, &req, &req.Device) {
		return
	}
	const why = "the tablet was wiped, lost or paired again"
	h := s.hand
	h.mu.Lock()
	err := h.loadLocked()
	var queued []string
	if err == nil {
		h.Devices[req.Device] = &handDevice{Lost: true}
		for n, a := range h.Answers {
			if a.Device != req.Device {
				continue
			}
			switch a.State {
			case handFace:
				a.State, a.Why = handNo, why
			case handTower:
				queued = append(queued, n)
			}
		}
		err = h.saveLocked()
	}
	h.mu.Unlock()
	if err == nil {
		err = s.voidOut(why, queued...)
	}
	s.towerLog(map[string]any{"action": "handin/lost", "allowed": err == nil, "device": req.Device, "queued": len(queued)})
	if err != nil { // the caller says it again until this is on disk
		httpError(w, http.StatusServiceUnavailable, "this could not be written down")
		return
	}
	s.hub.publish(map[string]any{"type": "handin"})
	writeJSON(w, http.StatusOK, map[string]any{})
}

// POST /api/rc/handin/back {tablet, n}: he takes one back, perhaps one that never came. sent: it is gone,
// and never comes any more. no: tower has it, or may have it.
func (s *server) handleHandBack(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Device string `json:"tablet"`
		N      string `json:"n"`
	}
	if !handBody(w, r, &req, &req.Device) {
		return
	}
	if !handNumberRe.MatchString(req.N) {
		handSays(w, handNo, "a number of a form that this server does not know")
		return
	}
	const why = "you took it back"
	h := s.hand
	h.mu.Lock()
	err := h.loadLocked()
	if err != nil {
		h.mu.Unlock()
		httpError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	a := h.Answers[req.N]
	switch {
	case a == nil:
		h.Answers[req.N] = &handAnswer{handSlip: handSlip{N: req.N}, Device: req.Device, Got: time.Now().Unix(), State: handNo, Why: why}
		err = h.saveLocked()
	case a.Device != req.Device:
		h.mu.Unlock()
		handSays(w, handNo, "this number is not of this device")
		return
	case a.State == handFace:
		a.State, a.Why = handNo, why
		err = h.saveLocked()
	}
	state := h.Answers[req.N].State
	h.mu.Unlock()
	if err == nil && state == handTower {
		err = s.voidOut(why, req.N)
		if a, ok := h.get(req.N); ok {
			state = a.State
		}
	}
	s.towerLog(map[string]any{"action": "handin/back", "allowed": err == nil && state == handNo, "device": req.Device, "n": req.N})
	switch {
	case err != nil:
		httpError(w, http.StatusServiceUnavailable, "this could not be written down")
	case state == handNo:
		s.hub.publish(map[string]any{"type": "handin"})
		handSays(w, handSent, "")
	default:
		handSays(w, handNo, "tower has it, or may have it")
	}
}

// POST /api/rc/handin/answer {tablet, until, v, n, kind, how, ask, card, text, at[, sig]} → {state, why}
func (s *server) handleHandAnswer(w http.ResponseWriter, r *http.Request) {
	var req struct {
		handSlip
		Device string `json:"tablet"`
		Until  int64  `json:"until"`
	}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16))
	dec.DisallowUnknownFields()
	if dec.Decode(&req) != nil || !handDeviceRe.MatchString(req.Device) || !handNumberRe.MatchString(req.N) {
		handSays(w, handNo, "an answer of a form that this server does not know")
		return
	}
	now := time.Now()
	a := handAnswer{handSlip: req.handSlip, Device: req.Device, Got: now.Unix(), Until: min(req.Until, now.Add(handinLive).Unix())}
	if _, _, _, err := s.tower.load(); err != nil { // not a word about the answer
		httpError(w, http.StatusServiceUnavailable, "the overview is unreadable")
		return
	}
	// one at a time, with the phone's answers: each finds what the one before it left
	s.replyMu.Lock()
	defer s.replyMu.Unlock()
	h := s.hand
	h.mu.Lock()
	err := h.loadLocked()
	if err != nil {
		h.mu.Unlock()
		httpError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	if had := h.Answers[a.N]; had != nil { // the caller did not hear the first reply, or he took it back
		state, why := had.State, had.Why
		if had.Device != a.Device {
			state, why = handNo, "this number was used before"
		}
		h.mu.Unlock()
		handSays(w, state, why)
		return
	}
	full := len(h.Answers) >= handinKnown
	h.mu.Unlock()
	if full {
		handSays(w, handNo, "too many answers came from this tablet")
		return
	}

	bytes := len(a.Text)
	need, why := s.handNeeds(a, h.device(a.Device))
	switch {
	case why != "":
		a.State, a.Why = handNo, why
	case need == handFace:
		if a.State = handFace; h.waiting(a) >= handinWaiting {
			a.State, a.Why = handNo, "too many answers wait for your face already: look at your phone first"
		}
	default:
		a.State, a.Why = s.handOn(a, passkeyReceipt{})
	}
	if a.State == handNo { // its number stays known; nothing else of it does
		if !a.proper() { // may hold anything, and it goes into the log
			a.Kind, a.How, a.Ask = "", "", ""
		}
		a.Text, a.Card, a.Sig = "", "", ""
	}
	if a.State == handNo || a.State == handFace {
		if err := h.put(a); err != nil {
			a.State, a.Why = "", err.Error()
		}
	}
	if a.State == "" {
		httpError(w, http.StatusServiceUnavailable, a.Why)
		return
	}
	s.towerLog(map[string]any{"action": "handin/answer", "allowed": a.State != handNo, "device": a.Device, "n": a.N, "ask": a.Ask, "kind": a.Kind, "how": a.How, "state": a.State, "reason": a.Why, "bytes": bytes})
	if a.State == handFace {
		s.notifyHandin(a.N, "An answer that you gave on your tablet waits for your face.")
	}
	handSays(w, a.State, a.Why)
}

func (h *handStore) device(name string) handDevice {
	h.mu.Lock()
	defer h.mu.Unlock()
	if d := h.Devices[name]; d != nil {
		return *d
	}
	return handDevice{}
}

// waiting counts the answers that wait for his face, besides those that a takes the place of.
func (h *handStore) waiting(a handAnswer) (n int) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, x := range h.Answers {
		if x.State == handFace && !a.replaces(x) {
			n++
		}
	}
	return n
}

func (a handAnswer) replaces(x *handAnswer) bool {
	return a.State != handNo && a.Ask != "" && x.State == handFace && x.Ask == a.Ask && x.Device == a.Device && x.N != a.N
}

var errHandLost = errors.New("this tablet is not paired any more")

// put stores an answer. An earlier one of this device to the same question, that still waited for his face,
// ends. Nothing but a refusal is stored for a device that was lost meanwhile.
func (h *handStore) put(a handAnswer) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	if err := h.loadLocked(); err != nil {
		return err
	}
	if d := h.Devices[a.Device]; a.State != handNo && (d == nil || d.Lost || d.Key == nil) {
		return errHandLost
	}
	for _, x := range h.Answers {
		if a.replaces(x) {
			x.State, x.Why = handNo, "you answered it again"
		}
	}
	was := h.Answers[a.N]
	h.Answers[a.N] = &a
	if h.saveLocked() != nil {
		if delete(h.Answers, a.N); was != nil {
			h.Answers[a.N] = was
		}
		return errors.New("the answer could not be written down")
	}
	return nil
}

// proper: the one form that an answer has.
func (a handSlip) proper() bool {
	return a.V == 1 && (a.Kind == "button" || a.Kind == "words") && (a.How == "" || a.How == "passcode" || a.How == "face") &&
		(a.Ask == "") == (a.Card == "") && (a.Ask == "" || handAskRe.MatchString(a.Ask)) && (a.Kind != "button" || a.Ask != "") &&
		len(a.Card) <= 80 && (a.Sig != "") == (a.How == "passcode")
}

// handNeeds: what this answer needs now, "" (nothing more) or his face; or why it is not taken. It looks
// at the device, the form, tower's overview, the version, HOLD, the marks and the signature.
func (s *server) handNeeds(a handAnswer, dev handDevice) (need, why string) {
	switch {
	case dev.Lost || dev.Key == nil:
		return "", "this tablet is not paired any more"
	case !a.proper():
		return "", "an answer of a form that this server does not know"
	case strings.TrimSpace(a.Text) == "" || len(a.Text) > handinMax || handStrangeRe.MatchString(a.Text):
		return "", "it is empty, too long, or holds a sign that does not go along"
	case time.Now().Unix() >= a.Until:
		return "", "it is older than 24 hours. Look at the new pages and send it again"
	case looksConfirmed(a.Text):
		return "", "it reads like deck-remote's own line about a confirmed answer. Say it in other words"
	}
	if a.How == "passcode" {
		sig, err := base64.StdEncoding.DecodeString(a.Sig)
		pub, _ := hex.DecodeString(dev.Key.Sign)
		switch {
		case dev.Key.State == "waits":
			return "", "your phone still asks whether this tablet may confirm with its passcode. Say yes there first, then send it again"
		case dev.Key.State != "in":
			return "", "this tablet may not confirm with its passcode"
		case err != nil || len(pub) != ed25519.PublicKeySize || !ed25519.Verify(pub, a.signed(a.Device, dev.Key.Sign), sig):
			return "", "the signature does not fit. If you sent this yourself, pair the tablet again; if not, say that it is lost"
		}
	}
	if a.Ask == "" {
		if a.How == "face" {
			return handFace, ""
		}
		return "", ""
	}
	ask, c, why := s.handAsk(a)
	if why != "" {
		return "", why
	}
	choices := askChoices(ask)
	if a.Kind == "words" {
		if a.How == "face" {
			return handFace, ""
		}
		// words that repeat a button need what that button needs
		typed := foldAnswer(a.Text)
		for _, ch := range choices {
			for _, k := range []string{"reply", "label"} {
				reply, _ := ch["reply"].(string)
				if v, _ := ch[k].(string); v == "" || foldAnswer(v) != typed || handWeight(choices, reply) == "" || a.How == "passcode" && handWeight(choices, reply) == "passcode" {
					continue
				}
				return "", "these are the words of a button that needs more than that. Use the button"
			}
		}
		return "", ""
	}
	if c.Hold != "" {
		return "", "this question is on HOLD: " + oneLineGo(c.Hold, 120)
	}
	if !choiceOffered(ask, c.ChoicesRev, a.Text) {
		return "", "this question does not offer that answer any more"
	}
	if prior, taken := s.choiceTaken(a.Ask, c.ChoicesRev, a.Text, true, nil); taken {
		return "", "it was answered already: " + oneLineGo(prior.Reply, 80)
	}
	if w := handWeight(choices, a.Text); w != "" && (w != "passcode" || a.How != "passcode") {
		return handFace, ""
	}
	return "", ""
}

const handUnchecked = "this question could not be checked. Send it again"

// handAsk is the question as it is now, when it still is the version that he read.
func (s *server) handAsk(a handAnswer) (map[string]any, *towerCard, string) {
	ask, open := s.tower.ask(a.Ask)
	if !open {
		return nil, nil, "this question is closed"
	}
	c, err := s.buildCard(ask)
	if err != nil {
		return nil, nil, handUnchecked
	}
	if c.Rev != a.Card {
		return nil, nil, "this question changed after you read it. Look at it again"
	}
	return ask, c, ""
}

// handWeight is what a button needs: "" (light), "passcode", or "face". Every entry with this reply counts, and
// the heaviest wins; without a mark, or with both, it is "face".
func handWeight(choices []map[string]any, reply string) string {
	weight := "face"
	for i, c := range slices.DeleteFunc(slices.Clone(choices), func(c map[string]any) bool { return c["reply"] != reply }) {
		w := "face"
		switch pass, marked := c["passcode"]; {
		case isLight(c) && (!marked || pass == false):
			w = ""
		case !isLight(c) && pass == true:
			w = "passcode"
		}
		if i == 0 || len(w) > 0 && (weight == "" || w == "face") {
			weight = w
		}
	}
	return weight
}

// handOn gives an accepted answer to the outbox, with the line for tower. state "": it could not be stored,
// and the caller may try again. replyMu is held.
func (s *server) handOn(a handAnswer, face passkeyReceipt) (state, why string) {
	now := time.Now()
	proof := ""
	switch {
	case face.Method != "":
		proof = "confirmed with Face ID"
	case a.How == "passcode":
		proof = "confirmed with the passcode"
	}
	item := outItem{ID: newRequestID(), Hand: a.N, Ask: a.Ask, Text: a.Text, At: now.UnixMilli()}
	stamp := now.UTC().Format("2006-01-02T15:04Z")
	undo := func() {}
	switch {
	case a.Kind == "button":
		ask, c, why := s.handAsk(a)
		if why != "" {
			return handNo, why
		}
		rec, back, free := s.reserveChoice(a.Ask, c.ChoicesRev, a.Text, true, nil)
		if !free {
			return handNo, "it was answered already: " + oneLineGo(rec.Reply, 80)
		}
		undo, item.Rev, item.Choice = back, c.ChoicesRev, &rec
		if proof != "" {
			proof = "; " + proof
		}
		text, _ := ask["text"].(string)
		item.Msg = "[deck-remote reply] ask " + a.Ask + " (" + oneLineGo(text, 80) + "): " + a.Text + "\n" +
			"(answered on " + a.Device + " via deck-remote at " + stamp + "; ask revision " + c.ChoicesRev + proof + "; journal it --to answered and fan out)"
	default:
		if proof == "" {
			proof = "without Face ID: no yes to anything that deletes, spends, gives a right, changes something live or cannot be undone"
		}
		head, tail := "[deck-remote message] from "+a.Device, ""
		if a.Ask != "" {
			title, _ := s.askTitle(a.Ask)
			head, tail = "[deck-remote reply] ask "+a.Ask+" ("+oneLineGo(title, 80)+"), words from "+a.Device, "; card "+a.Card[:min(12, len(a.Card))]
		}
		item.Msg = head + ", " + proof + ":\n> " + strings.ReplaceAll(a.Text, "\n", "\n> ") + "\n(via deck-remote at " + stamp + tail + ")"
	}
	item.Msg = strings.ToValidUTF8(item.Msg, "\ufffd")
	was, had := s.hand.get(a.N)
	a.State, a.Why = handTower, ""
	if err := s.hand.put(a); err != nil { // its number first: whatever happens now, it never goes twice
		undo()
		if errors.Is(err, errHandLost) {
			return handNo, err.Error()
		}
		return "", err.Error()
	}
	if err := s.addOut(item, ""); err != nil {
		undo()
		s.hand.mu.Lock()
		if delete(s.hand.Answers, a.N); had {
			s.hand.Answers[a.N] = &was
		}
		_ = s.hand.saveLocked()
		s.hand.mu.Unlock()
		if errors.Is(err, errOutboxFull) {
			return handNo, "too many answers wait for tower already"
		}
		return "", "the answer could not be stored"
	}
	if s.hand.device(a.Device).Lost { // "lost" does not wait for this: it came before the outbox had it
		_ = s.voidOut(errHandLost.Error(), a.N)
	}
	if item.Choice != nil {
		s.keepChoices()
	}
	s.kickOutbox()
	return handTower, ""
}

// voidOut takes answers out of the queue to tower. That they must not go is on disk first; the worker goes on
// with what cannot be done at once.
func (s *server) voidOut(why string, numbers ...string) error {
	if len(numbers) == 0 {
		return nil
	}
	s.towerMu.Lock()
	s.loadOutboxLocked()
	var ids []string
	for _, it := range s.outbox {
		if it.State == typedWaiting && it.Hand != "" && slices.Contains(numbers, it.Hand) {
			it.Void = why
			ids = append(ids, it.ID)
		}
	}
	err := s.saveOutboxLocked()
	s.towerMu.Unlock()
	if err != nil {
		return err
	}
	var all sync.WaitGroup
	for _, id := range ids {
		all.Go(func() {
			// while agent-deck is being asked to take it, nobody knows yet: a moment later it is known
			for end := time.Now().Add(handinSettle); !s.dropOut(id) && s.outBusy(id) && time.Now().Before(end); {
				time.Sleep(50 * time.Millisecond)
			}
		})
	}
	all.Wait()
	s.kickOutbox()
	return nil
}

// outBusy: this answer is being handed to agent-deck, or taken out of its queue, at this moment.
func (s *server) outBusy(id string) bool {
	s.towerMu.Lock()
	defer s.towerMu.Unlock()
	it := s.outItemLocked(id)
	return it != nil && it.State == typedWaiting && (it.swapping || it.Handed != 0 && it.SendID == "")
}

// dropOut takes one such answer out, when nothing of it was typed.
func (s *server) dropOut(id string) bool {
	if _, ok := s.holdOut(func() *outItem { return s.outItemLocked(id) }); !ok {
		return false
	}
	s.towerMu.Lock()
	it := s.outItemLocked(id)
	if it == nil {
		s.towerMu.Unlock()
		return true
	}
	x := *it
	s.towerMu.Unlock()
	s.hand.end(x.Hand, handNo, x.Void) // before it leaves the outbox: who no longer finds it there reads how it ended
	s.towerMu.Lock()
	s.outbox = slices.DeleteFunc(s.outbox, func(o *outItem) bool { return o == it })
	_ = s.saveOutboxLocked()
	s.towerMu.Unlock()
	ev := map[string]any{"type": "tower-reply-result", "requestId": x.ID, "ask": x.Ask, "state": choiceFailed, "error": x.Void, "ts": time.Now().Unix()}
	if x.Choice != nil { // the buttons come back
		if done, err := s.settleChoice(x.Ask, *x.Choice, choiceFailed, x.Void); err == nil {
			ev["choice"] = done
		}
	}
	s.hub.publish(ev)
	return true
}

// resumeHandin, once at start: an answer that was accepted and is not in the outbox. A crash fell between
// the two, or between tower's verdict and this record.
func (s *server) resumeHandin() {
	if s.tower == nil {
		return
	}
	s.towerMu.Lock()
	s.loadOutboxLocked()
	has := map[string]bool{}
	for _, it := range s.outbox {
		has[it.Hand] = true
	}
	s.towerMu.Unlock()
	h := s.hand
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.loadLocked() != nil {
		return
	}
	for n, a := range h.Answers {
		if a.State == handTower && !has[n] {
			a.State, a.Why = handQuiet, "deck-remote stopped before it knew"
			_ = h.saveLocked()
		}
	}
}

// --- his phone ----------------------------------------------------------------------

// sweepHandin ends what does not count any more: too old, or its question changed, closed, went on HOLD or was
// answered elsewhere.
func (s *server) sweepHandin() {
	if _, _, _, err := s.tower.load(); err != nil { // that says nothing about any question
		return
	}
	h := s.hand
	h.mu.Lock()
	var wait []handAnswer
	if h.loadLocked() == nil {
		for _, a := range h.Answers {
			if a.State == handFace {
				wait = append(wait, *a)
			}
		}
	}
	h.mu.Unlock()
	for _, a := range wait {
		if _, why := s.handNeeds(a, h.device(a.Device)); why != "" && why != handUnchecked {
			h.mu.Lock()
			if x := h.Answers[a.N]; x != nil && x.State == handFace {
				x.State, x.Why = handNo, why
				_ = h.saveLocked()
			}
			h.mu.Unlock()
		}
	}
}

// handItem is one thing that waits for his face, as the phone shows it. fp covers all of it that he reads.
type handItem struct {
	ID     string     `json:"id"`   // the number of an answer, or "key:<device>"
	Kind   string     `json:"kind"` // button | words | key
	Device string     `json:"device"`
	Text   string     `json:"text,omitempty"`
	At     int64      `json:"at,omitempty"`
	Until  int64      `json:"until,omitempty"`
	Code   string     `json:"code,omitempty"`
	Card   *towerCard `json:"card,omitempty"` // the question as it is now; its version is the one that he answered
	FP     string     `json:"fp"`
}

func (s *server) handItem(id string) (handItem, handAnswer, bool) {
	h := s.hand
	h.mu.Lock()
	var it handItem
	var a handAnswer
	ok := h.loadLocked() == nil
	if device, isKey := strings.CutPrefix(id, "key:"); ok && isKey {
		d := h.Devices[device]
		if ok = d != nil && !d.Lost && d.Key != nil && d.Key.State == "waits"; ok {
			it = handItem{ID: id, Kind: "key", Device: device, At: d.Key.Asked, Code: handCode(d.Key.Pub, d.Key.Sign), FP: d.Key.Pub + d.Key.Sign}
		}
	} else if ok {
		x := h.Answers[id]
		if ok = x != nil && x.State == handFace; ok {
			a = *x
			it = handItem{ID: id, Kind: a.Kind, Device: a.Device, Text: a.Text, At: a.At, Until: a.Until}
		}
	}
	h.mu.Unlock()
	if !ok {
		return it, a, false
	}
	if a.Ask != "" {
		_, c, why := s.handAsk(a)
		if why != "" {
			return it, a, false
		}
		it.Card, it.FP = c, a.Ask+"\n"+c.Rev
	}
	b, _ := json.Marshal([]any{it.ID, it.Kind, it.Device, it.Text, it.FP})
	sum := sha256.Sum256(b)
	it.FP = hex.EncodeToString(sum[:])
	return it, a, true
}

// GET /api/rc/tower/handin. Behind authAct.
func (s *server) handleHandList(w http.ResponseWriter, _ *http.Request) {
	s.sweepHandin()
	h := s.hand
	h.mu.Lock()
	if err := h.loadLocked(); err != nil {
		h.mu.Unlock()
		httpError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	var ids []string
	for d := range h.Devices {
		ids = append(ids, "key:"+d)
	}
	for n, a := range h.Answers {
		if a.State == handFace {
			ids = append(ids, n)
		}
	}
	h.mu.Unlock()
	items := []handItem{}
	for _, id := range ids {
		if it, _, ok := s.handItem(id); ok {
			items = append(items, it)
		}
	}
	slices.SortFunc(items, func(a, b handItem) int {
		return strings.Compare(fmt.Sprintf("%020d%s", a.At, a.ID), fmt.Sprintf("%020d%s", b.At, b.ID))
	})
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

type handConfirm struct {
	ID        string          `json:"id"`
	FP        string          `json:"fp"` // of what the phone showed
	Drop      bool            `json:"drop,omitempty"`
	Assertion json.RawMessage `json:"assertion,omitempty"`
}

func (s *server) handShown(w http.ResponseWriter, r *http.Request) (handConfirm, handItem, handAnswer, bool) {
	var req handConfirm
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, passkeyBodyMax)).Decode(&req) != nil {
		httpError(w, http.StatusBadRequest, "bad json")
		return req, handItem{}, handAnswer{}, false
	}
	s.sweepHandin()
	it, a, ok := s.handItem(req.ID)
	if !ok {
		writeJSON(w, http.StatusConflict, map[string]any{"code": "over", "error": "this does not wait any more: nothing was sent"})
		return req, it, a, false
	}
	if subtle.ConstantTimeCompare([]byte(it.FP), []byte(req.FP)) != 1 {
		writeJSON(w, http.StatusConflict, map[string]any{"code": "changed", "error": "this changed since it was shown: nothing was sent. Look at it again"})
		return req, it, a, false
	}
	return req, it, a, true
}

// POST /api/rc/tower/handin/challenge {id, fp}. Behind authAct.
func (s *server) handleHandChallenge(w http.ResponseWriter, r *http.Request) {
	dt, ok := s.passkeyActor(w, r)
	if !ok {
		return
	}
	req, it, _, ok := s.handShown(w, r)
	if !ok {
		return
	}
	entry := map[string]any{"action": "handin/challenge", "allowed": false, "device": dt.Name, "login": tsLogin(r), "n": it.ID}
	no := func(code int, why string) {
		entry["reason"], entry["code"] = why, code
		s.towerLog(entry)
		httpError(w, code, why+": nothing was sent")
	}
	wa, why := s.webAuthn()
	if why != "" {
		no(http.StatusConflict, why)
		return
	}
	if !s.passkeys.allow("challenge:" + dt.ID) {
		no(http.StatusTooManyRequests, "too many Face ID requests, wait a minute")
		return
	}
	assertion, session, code, why := s.beginPasskey(wa, dt, "", entry)
	if why != "" {
		no(code, why)
		return
	}
	ch := s.passkeys.storeChallenge(session.Challenge, runChallenge{id: challengeID8(session.Challenge), kind: "handin", ask: req.ID, item: -1, sha: it.FP, device: dt.ID, session: *session})
	entry["allowed"], entry["challenge"] = true, ch.id
	s.towerLog(entry)
	writeJSON(w, http.StatusOK, map[string]any{"options": assertion, "challenge": ch.id, "expiresIn": int(passkeyChallengeTTL / time.Second)})
}

// POST /api/rc/tower/handin/confirm {id, fp, assertion} or {id, fp, drop: true}. Behind authAct. The words come from
// this machine's disk, never back from the phone.
func (s *server) handleHandConfirm(w http.ResponseWriter, r *http.Request) {
	dt, ok := s.passkeyActor(w, r)
	if !ok {
		return
	}
	s.replyMu.Lock()
	defer s.replyMu.Unlock()
	req, it, a, ok := s.handShown(w, r)
	if !ok {
		return
	}
	entry := map[string]any{"action": "handin/confirm", "allowed": false, "device": dt.Name, "login": tsLogin(r), "n": it.ID, "ask": a.Ask}
	h := s.hand
	setKey := func(state string) bool {
		h.mu.Lock()
		defer h.mu.Unlock()
		d := h.Devices[it.Device]
		if d == nil || d.Lost || d.Key == nil || d.Key.State != "waits" || handCode(d.Key.Pub, d.Key.Sign) != it.Code {
			return false
		}
		d.Key.State = state
		if h.saveLocked() != nil {
			d.Key.State = "waits"
			return false
		}
		return true
	}
	if req.Drop { // it takes nothing in, so it needs no face
		done := true
		if it.Kind == "key" {
			done = setKey(handNo)
		} else {
			h.end(it.ID, handNo, "you threw it away on your phone")
		}
		entry["action"], entry["allowed"] = "handin/drop", done
		s.towerLog(entry)
		if !done {
			httpError(w, http.StatusConflict, "this does not wait any more")
			return
		}
		s.hub.publish(map[string]any{"type": "handin"})
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
		return
	}
	bind := func(ch runChallenge) string {
		if ch.kind != "handin" || ch.ask != it.ID || ch.sha != it.FP {
			return "it was given for something else"
		}
		return ""
	}
	recheck := func(runChallenge) (int, string) {
		if now, _, ok := s.handItem(it.ID); !ok || now.FP != it.FP {
			return http.StatusConflict, "it changed meanwhile"
		}
		return 0, ""
	}
	face, code, why := s.spendAssertion(r, dt, req.Assertion, entry, bind, recheck)
	if why != "" {
		writeJSON(w, code, map[string]any{"code": "face_id_refused", "error": "Face ID was not accepted (" + why + "): nothing was sent"})
		return
	}
	if it.Kind == "key" {
		if !setKey("in") {
			httpError(w, http.StatusConflict, "this key does not wait any more: it was not let in")
			return
		}
		s.hub.publish(map[string]any{"type": "handin"})
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
		return
	}
	// "lost" does not wait for this one: once more, after his face
	x, _ := h.get(a.N)
	gone := x.State != handFace
	state := handNo
	why = "it does not wait any more"
	if !gone {
		state, why = s.handOn(a, face)
	}
	switch state {
	case handTower:
		s.hub.publish(map[string]any{"type": "handin"})
		writeJSON(w, http.StatusAccepted, map[string]any{"ok": true})
	case handNo:
		if !gone {
			h.end(a.N, handNo, why)
		}
		writeJSON(w, http.StatusConflict, map[string]any{"code": "over", "error": why + ": nothing was sent"})
	default:
		httpError(w, http.StatusServiceUnavailable, why+": nothing was sent")
	}
}

// notifyHandin: something new waits for his face. The words are fixed; nothing of the answer goes out.
func (s *server) notifyHandin(id, text string) {
	s.hub.publish(map[string]any{"type": "handin", "id": id})
	if s.push != nil {
		s.push.send(pushPayload{Title: "Tower", Kind: "handin", Body: text, wire: text})
	}
}

// handSettled: tower has it, or nobody knows (tower_outbox.go).
func (s *server) handSettled(n, state, msg string) {
	if state == choiceSent {
		s.hand.end(n, handSent, "")
		return
	}
	if state == choiceUnknown {
		s.hand.end(n, handQuiet, msg)
		return
	}
	s.hand.end(n, handNo, "tower did not get it ("+msg+")")
}
