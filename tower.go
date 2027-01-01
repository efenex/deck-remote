package main

// Optional "tower" feature (2026-10-18): deck-remote shows the operator's tower overview
// (ai-tooling/tower, scripts/overview.py -> state/overview/overview.json) as a tab next to the
// session list, and lets the operator answer an open ask from the phone.
//
// Off unless --tower-overview points at the JSON file. Reads are behind the usual bearer
// (shared or device token). ACTIONS (today: reply-to-ask) need BOTH a device token minted with
// the "act" capability AND the Tailscale identity header that `tailscale serve` injects on
// proxied requests (Tailscale-User-Login) matching --tower-operator; the shared token is never
// an action credential (it is forwarded upstream and was never scoped). Every action attempt,
// allowed or refused, is appended as one JSON line to <state>/deck-remote-tower-actions.log.
// "Send to session" (typing an ask's `! cmd` into a session) is deliberately NOT in v1.

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"mime"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	towerPollEvery = 10 * time.Second // file mtime poll for the SSE nudge
	towerReplyMax  = 4000             // bytes of reply text accepted from the phone
	towerDedupFor  = 10 * time.Second // same ask + same text within this window = a double tap
)

// towerStore reads the overview file with an mtime cache so the tab and the
// poller never parse an unchanged file twice.
type towerStore struct {
	path string

	mu    sync.Mutex
	mtime time.Time
	raw   []byte
	doc   map[string]any
}

func newTowerStore(path string) *towerStore {
	if strings.TrimSpace(path) == "" {
		return nil
	}
	return &towerStore{path: path}
}

// load returns the current document, re-reading only when the mtime moved.
func (t *towerStore) load() (map[string]any, []byte, time.Time, error) {
	st, err := os.Stat(t.path)
	if err != nil {
		return nil, nil, time.Time{}, err
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.doc != nil && st.ModTime().Equal(t.mtime) {
		return t.doc, t.raw, t.mtime, nil
	}
	b, err := os.ReadFile(t.path)
	if err != nil {
		return nil, nil, time.Time{}, err
	}
	var doc map[string]any
	if err := json.Unmarshal(b, &doc); err != nil {
		return nil, nil, time.Time{}, err
	}
	t.doc, t.raw, t.mtime = doc, b, st.ModTime()
	return doc, b, st.ModTime(), nil
}

// ask returns the open ask with this id, if any. Folded asks (the operator hid
// them in the laptop overview) are still open and live in `waiting_folded`.
func (t *towerStore) ask(id string) (map[string]any, bool) {
	doc, _, _, err := t.load()
	if err != nil || id == "" {
		return nil, false
	}
	for _, key := range []string{"waiting", "waiting_folded"} {
		items, _ := doc[key].([]any)
		for _, it := range items {
			m, _ := it.(map[string]any)
			if m != nil && m["id"] == id {
				return m, true
			}
		}
	}
	return nil, false
}

// --- identity ---------------------------------------------------------------

// tsLogin is the identity `tailscale serve` stamps on proxied requests. A
// client on the loopback side can forge it; that is accepted (loopback is the
// operator's own machine) because the act token remains the real secret.
// Callers must first check viaServeProxy: off that path nothing stamps or
// strips the header, so any client could claim any login.
func tsLogin(r *http.Request) string {
	return strings.TrimSpace(r.Header.Get("Tailscale-User-Login"))
}

// viaServeProxy reports whether r came from a loopback peer, the shape of a
// request relayed by `tailscale serve` (which stamps Tailscale-User-Login and
// strips any client copy). Serve may proxy to plain HTTP or, in the hybrid prod
// layout, to https+insecure://127.0.0.1:8443, so TLS on our side says nothing.
// What matters is the peer: the --tls-cert LAN fallback's pf anchor is a pure
// rdr (destination rewrite, no nat), so a LAN or tailnet client reaching the
// listener that way keeps its own source address, as does any client of a
// non-loopback --listen. For those the header is client-controlled: refuse.
func viaServeProxy(r *http.Request) (bool, string) {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		host = r.RemoteAddr
	}
	if ip := net.ParseIP(host); ip == nil || !ip.IsLoopback() {
		return false, "request did not come from loopback (tailscale serve); Tailscale-User-Login cannot be trusted"
	}
	return true, ""
}

// bearerHeaderOnly reads the token from the Authorization header only: an action
// must never be authorised by a ?token= left in a URL or a referrer log.
func bearerHeaderOnly(r *http.Request) string {
	return strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
}

// towerActionOK decides whether r may perform a tower action. Returns the
// device-token name on success and a short refusal reason otherwise.
func (s *server) towerActionOK(r *http.Request) (device string, reason string) {
	return s.actorOK(r, bearerHeaderOnly(r))
}

// actorOK is towerActionOK for a token the caller extracted (every caller passes the
// Authorization header; the terminal WebSocket uses a ticket instead, ws_ticket.go).
func (s *server) actorOK(r *http.Request, tok string) (device string, reason string) {
	if s.cfg.towerOperator == "" {
		return "", "actions disabled: --tower-operator not set"
	}
	dt, ok := s.tokens.find(tok)
	if !ok {
		if subtleConstantEq(tok, s.cfg.token) {
			return "", "the shared token cannot perform tower actions; mint a device token with caps [act]"
		}
		return "", "device token required"
	}
	if !dt.hasCap("act") {
		return "", "device token " + dt.Name + " lacks the act capability"
	}
	if ok, why := viaServeProxy(r); !ok {
		return dt.Name, why
	}
	login := tsLogin(r)
	if login == "" {
		return dt.Name, "no Tailscale-User-Login header (request did not come through tailscale serve)"
	}
	if !strings.EqualFold(login, s.cfg.towerOperator) {
		return dt.Name, "Tailscale identity is not the operator"
	}
	return dt.Name, ""
}

// authAct gates tower action endpoints. Refusals are logged with the reason.
func (s *server) authAct(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if s.tower == nil {
			httpError(w, http.StatusNotFound, "tower overview not configured")
			return
		}
		device, reason := s.towerActionOK(r)
		if reason != "" {
			s.towerLog(map[string]any{"action": r.URL.Path, "allowed": false, "device": device, "login": tsLogin(r), "reason": reason})
			httpError(w, http.StatusForbidden, reason)
			return
		}
		next.ServeHTTP(w, r)
	})
}

// towerLog appends one JSON line per action attempt. Never carries tokens or
// the reply text itself (the text reaches tower's journal, not this log).
func (s *server) towerLog(fields map[string]any) {
	fields["ts"] = time.Now().UTC().Format(time.RFC3339)
	b, err := json.Marshal(fields)
	if err != nil {
		return
	}
	path := filepath.Join(stateDir(s.cfg.homeDir), "deck-remote-tower-actions.log")
	f, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		log.Printf("tower: action log: %v", err)
		return
	}
	defer f.Close()
	_, _ = f.Write(append(b, '\n'))
}

// --- handlers ---------------------------------------------------------------

// GET /api/rc/tower — the overview document (read token). {enabled:false} when
// the feature is off, so the PWA can hide the tab.
func (s *server) handleTower(w http.ResponseWriter, r *http.Request) {
	if s.tower == nil {
		writeJSON(w, http.StatusOK, map[string]any{"enabled": false})
		return
	}
	doc, raw, mtime, err := s.tower.load()
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{"enabled": true, "error": "overview unreadable: " + err.Error()})
		return
	}
	s.sweepChoices(doc, time.Now())
	var buf bytes.Buffer
	buf.WriteString(`{"enabled":true,"mtime":`)
	buf.WriteString(time.Time(mtime).UTC().Format(`"2006-01-02T15:04:05Z"`))
	buf.WriteString(`,"actions":`)
	actions := "false"
	if s.cfg.towerOperator != "" {
		actions = "true"
	}
	buf.WriteString(actions)
	sends, _ := json.Marshal(s.choiceSends())
	buf.WriteString(`,"choice_sends":`)
	buf.Write(sends)
	dt, _ := s.tokens.find(bearerHeaderOnly(r))
	typed, _ := json.Marshal(s.typedSends(dt.hasCap("act")))
	buf.WriteString(`,"typed_sends":`)
	buf.Write(typed)
	buf.WriteString(`,"overview":`)
	buf.Write(bytes.TrimSpace(raw))
	buf.WriteString("}")
	writeTowerJSON(w, r, buf.Bytes())
}

// An explicit gzip preference takes precedence over a wildcard, including q=0.
func acceptsGzip(r *http.Request) bool {
	wildcard := false
	for _, line := range r.Header.Values("Accept-Encoding") {
		for item := range strings.SplitSeq(line, ",") {
			coding, params, err := mime.ParseMediaType(item)
			if err != nil {
				continue
			}
			allowed := true
			if value, ok := params["q"]; ok {
				q, err := strconv.ParseFloat(value, 64)
				allowed = err == nil && q > 0 && q <= 1
			}
			switch coding {
			case "gzip":
				return allowed
			case "*":
				wildcard = allowed
			}
		}
	}
	return wildcard
}

// Only the overview and model use this writer. Stream the model in parts.
func writeTowerJSON(w http.ResponseWriter, r *http.Request, parts ...[]byte) {
	h := w.Header()
	h.Set("Content-Type", "application/json")
	h.Set("Cache-Control", "no-store")
	h.Add("Vary", "Accept-Encoding")
	var out io.Writer = w
	var z *gzip.Writer
	if r.Method == http.MethodGet && acceptsGzip(r) {
		h.Del("Content-Length")
		h.Set("Content-Encoding", "gzip")
		z = gzip.NewWriter(w)
		out = z
	}
	failed := false
	for _, part := range parts {
		if _, err := out.Write(part); err != nil {
			log.Printf("%s: %v", r.URL.Path, err)
			failed = true
			break
		}
	}
	if z != nil {
		// it writes the rest, so a short answer fails only here
		if err := z.Close(); err != nil && !failed {
			log.Printf("%s: %v", r.URL.Path, err)
		}
	}
}

// GET /api/rc/tower/whoami — what the server sees for this request: the token
// kind/caps and the Tailscale identity header. This is how the operator verifies,
// after deploy, that `tailscale serve` really stamps the login (and overrides a
// forged one): curl it with and without a fake header.
func (s *server) handleTowerWhoami(w http.ResponseWriter, r *http.Request) {
	out := map[string]any{"host": sentHost(), "login": tsLogin(r), "operator_set": s.cfg.towerOperator != "", "actions_enabled": s.tower != nil && s.cfg.towerOperator != ""}
	tok := bearerHeaderOnly(r)
	if dt, ok := s.tokens.find(tok); ok {
		out["device"] = dt.Name
		out["caps"] = dt.effectiveCaps() // run:mut carries run:ro; the PWA checks caps by name
		out["act"] = dt.hasCap("act")
	} else if subtleConstantEq(bearer(r), s.cfg.token) {
		out["device"] = "shared"
	}
	if _, reason := s.towerActionOK(r); reason != "" {
		out["would_refuse"] = reason
	}
	if err := writeJSON(w, http.StatusOK, out); err != nil {
		log.Printf("/api/rc/tower/whoami: %v", err)
	}
}

type towerReplyReq struct {
	Ask  string `json:"ask"`
	Text string `json:"text"`
	// Set by a choice button only: the ask revision it was drawn from (tower_choices.go).
	ChoiceRev string `json:"choice_rev,omitempty"`
	// On a button for an ask on HOLD: the hold text the operator confirmed (tower_hold.go).
	HoldOK string `json:"hold_ok,omitempty"`
	// Set by a card only: the fingerprint of the card it was drawn from (tower_card.go).
	CardRev string `json:"card_rev,omitempty"`
	// A heavy answer: the WebAuthn assertion for exactly this answer (tower_heavy.go), and, when the
	// operator chose to answer again, the N of the send he saw (tower_choices.go).
	Assertion json.RawMessage `json:"assertion,omitempty"`
	After     *int            `json:"after,omitempty"`
	// Made by the page for one typed answer, so that a repeat after a lost response is recognised.
	ClientID string `json:"client_id,omitempty"`
}

// POST /api/rc/tower/reply {ask, text[, choice_rev]} — the operator's answer to an open ask,
// sent to the tower session as a message tower journals and fans out (/ask).
// Gated by authAct. The ask must exist in the CURRENT overview (a stale tab
// cannot answer something already closed).
func (s *server) handleTowerReply(w http.ResponseWriter, r *http.Request) {
	var req towerReplyReq
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<16)).Decode(&req); err != nil {
		httpError(w, http.StatusBadRequest, "bad json")
		return
	}
	req.Ask = strings.TrimSpace(req.Ask)
	req.Text = strings.TrimSpace(req.Text)
	if req.Ask == "" || req.Text == "" {
		httpError(w, http.StatusBadRequest, "ask and text are required")
		return
	}
	if len(req.Text) > towerReplyMax {
		httpError(w, http.StatusBadRequest, "reply too long")
		return
	}
	// A repeat after a lost response can arrive while the first is still here: one at a time, so that
	// it finds what the first one left.
	s.replyMu.Lock()
	defer s.replyMu.Unlock()
	rev := req.ChoiceRev
	ask, ok := s.tower.ask(req.Ask)
	if !ok {
		if rev != "" {
			writeJSON(w, http.StatusNotFound, map[string]any{"code": "ask_closed", "error": "this ask is closed: nothing was sent"})
			return
		}
		httpError(w, http.StatusNotFound, "ask not open in the current overview")
		return
	}
	if req.CardRev != "" && rev == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"code": "card_answer", "error": "a card sends only the answers it offers: nothing was sent"})
		return
	}
	device, _ := s.towerActionOK(r)
	var rec choiceSend
	var undo func()
	var old string // the waiting answer that this one replaces
	var faceID passkeyReceipt
	if rev != "" {
		if !choiceOffered(ask, rev, req.Text) {
			writeJSON(w, http.StatusConflict, map[string]any{"code": "ask_changed", "error": "this ask changed since the button was drawn: nothing was sent"})
			return
		}
		heavy := !choiceLight(ask, req.Text)
		// before the card and Face ID are looked at: the repeat of an answer that did arrive is told so
		if prior, taken := s.choiceTaken(req.Ask, rev, req.Text, heavy, req.After); taken {
			s.writeAlreadySent(w, req.Ask, prior)
			return
		}
		if req.CardRev != "" {
			if code, body := s.cardRefusal(ask, req.CardRev); code != 0 {
				writeJSON(w, code, body)
				return
			}
		}
		if heavy && (len(req.Assertion) == 0 || string(req.Assertion) == "null") {
			s.refuseHeavy(w, r, req, device, http.StatusForbidden, "needs_face_id", "this answer needs Face ID: nothing was sent. Tap it again in the app; if no Face ID comes up, reload the app first (Settings, Resync)")
			return
		}
		// before the reservation: an unconfirmed tap leaves the buttons as they were; and before the
		// assertion is spent, so that the confirmed repeat carries the same one
		if code, why, extra := s.holdRefusal(isAsk(req.Ask), req.HoldOK); code != 0 {
			extra["error"] = why
			writeJSON(w, code, extra)
			return
		}
		if heavy {
			var code int
			var why string
			if faceID, code, why = s.verifyAnswerAssertion(r, req); why != "" {
				s.refuseHeavy(w, r, req, device, code, "face_id_refused", "Face ID was not accepted ("+why+"): nothing was sent. Tap the answer again")
				return
			}
		}
		// the last check: from here on an answer that still waits gives its place to this one
		if waits, ok := s.choiceWaiting(req.Ask, rev); ok {
			if old, ok = s.startSwap(req.Ask, waits); !ok {
				s.writeAlreadySent(w, req.Ask, waits)
				return
			}
			s.towerUndup(req.Ask, waits.Reply)
		}
		var free bool
		if rec, undo, free = s.reserveChoice(req.Ask, rev, req.Text, heavy, req.After); !free {
			s.endSwap(old)
			s.writeAlreadySent(w, req.Ask, rec)
			return
		}
	}
	drop := func() { // it was not stored after all: everything as it was
		s.towerUndup(req.Ask, req.Text) // a retry must not read as a double tap
		if undo != nil {
			undo()
			s.endSwap(old)
		}
	}
	if rev == "" {
		if len(req.ClientID) > 64 {
			httpError(w, http.StatusBadRequest, "client_id too long")
			return
		}
		if prior, found := s.priorTyped(req.ClientID, req.Ask, req.Text); found {
			writeJSON(w, http.StatusOK, map[string]any{"ok": true, "repeat": true, "requestId": prior.ID, "ask": req.Ask, "state": prior.State, "error": prior.Error})
			return
		}
		// after the repeat above: that one sends nothing, and "nothing was sent" would be untrue there
		if reply := heavyTyped(ask, req.Text); reply != "" {
			s.refuseHeavy(w, r, req, device, http.StatusForbidden, "needs_face_id", "“"+reply+"” needs Face ID, so it goes by its button only: nothing was sent. Tap the button under the question (“Answer again” brings it back after an earlier answer). No such button: reload the app")
			return
		}
		if looksConfirmed(req.Text) {
			s.refuseHeavy(w, r, req, device, http.StatusBadRequest, "looks_confirmed", "this text reads like deck-remote's own line about a confirmed answer: nothing was sent. Say it in other words")
			return
		}
	}
	if faceID.Method == "" && s.towerDup(req.Ask, req.Text) { // one Face ID is one tap: never a double one
		if undo != nil {
			undo()
			s.endSwap(old)
		}
		httpError(w, http.StatusConflict, "same reply sent seconds ago")
		return
	}
	askText, _ := ask["text"].(string)
	drawnFrom := ""
	if rev != "" {
		// the tap can wait minutes for a busy tower: tower compares this with the ask as it is then
		drawnFrom = "; ask revision " + rev
	}
	drawnFrom += heavyNote(ask, rev, faceID, rec)
	now := time.Now()
	msg := "[deck-remote reply] ask " + req.Ask + " (" + oneLineGo(askText, 80) + "): " + req.Text + "\n" +
		"(answered by " + device + " via deck-remote at " + now.UTC().Format("2006-01-02T15:04Z") + drawnFrom + "; journal it --to answered and fan out)"
	reqID := newRequestID()
	if rev == "" {
		if err := s.addTyped(typedReply{ID: reqID, Client: req.ClientID, Ask: req.Ask, Text: req.Text, State: typedWaiting, At: now.UnixMilli(), Started: true}); err != nil {
			s.towerUndup(req.Ask, req.Text)
			httpError(w, http.StatusInsufficientStorage, "nothing was sent: the answer could not be stored")
			return
		}
	}
	target := s.cfg.towerSession
	logged := map[string]any{"action": "reply", "allowed": true, "device": device, "login": tsLogin(r), "ask": req.Ask, "target": target, "requestId": reqID, "bytes": len(req.Text)}
	if rev != "" && req.HoldOK != "" { // a button on HOLD: the confirmed text, from the feed
		if h := holdOf(ask); h.why == req.HoldOK {
			logged["hold_confirmed"] = h.why
		}
	}
	if req.CardRev != "" {
		logged["card_rev"] = req.CardRev
	}
	if faceID.Method != "" { // tower finds here that this heavy answer was confirmed
		logged["heavy"], logged["auth"] = true, faceID
	}
	item := outItem{ID: reqID, Ask: req.Ask, Text: req.Text, Rev: rev, Client: req.ClientID, At: now.UnixMilli(), Msg: strings.ToValidUTF8(msg, "\ufffd")}
	if rev != "" {
		item.Choice = &rec
	}
	if err := s.addOut(item, old); err != nil {
		drop()
		if rev == "" {
			s.updateTyped(reqID, func(*typedReply) bool { return false })
		}
		if errors.Is(err, errOutboxFull) {
			httpError(w, http.StatusServiceUnavailable, err.Error())
		} else {
			httpError(w, http.StatusInsufficientStorage, "nothing was sent: the answer could not be stored")
		}
		return
	}
	if rev != "" {
		s.keepChoices()
	}
	s.towerLog(logged)
	s.kickOutbox()
	writeJSON(w, http.StatusAccepted, map[string]any{"ok": true, "requestId": reqID, "ask": req.Ask, "target": target, "t": rec.T})
}

// towerDup remembers the last (ask, text) for a short window so a double tap
// on the phone does not journal two answers.
func (s *server) towerDup(ask, text string) bool {
	s.towerMu.Lock()
	defer s.towerMu.Unlock()
	key := ask + "\x00" + text
	now := time.Now()
	if t, ok := s.towerLast[key]; ok && now.Sub(t) < towerDedupFor {
		return true
	}
	if s.towerLast == nil {
		s.towerLast = map[string]time.Time{}
	}
	for k, t := range s.towerLast {
		if now.Sub(t) > towerDedupFor {
			delete(s.towerLast, k)
		}
	}
	s.towerLast[key] = now
	return false
}

// towerUndup drops the dedupe entry towerDup reserved, for a reply that was
// never queued or whose delivery failed. towerDup reserves before the submit
// (not after) so two concurrent taps cannot both pass the check.
func (s *server) towerUndup(ask, text string) {
	s.towerMu.Lock()
	defer s.towerMu.Unlock()
	delete(s.towerLast, ask+"\x00"+text)
}

// runTowerWatch publishes an SSE nudge when the overview file's mtime moves, so
// an open tab reloads within towerPollEvery. No parsing here; the tab fetches.
func (s *server) runTowerWatch(ctx context.Context) {
	if s.tower == nil {
		return
	}
	var last time.Time
	t := time.NewTicker(towerPollEvery)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			st, err := os.Stat(s.tower.path)
			if err != nil {
				continue
			}
			if !st.ModTime().Equal(last) {
				if !last.IsZero() {
					s.hub.publish(map[string]any{"type": "tower-overview", "mtime": st.ModTime().UTC().Format(time.RFC3339), "ts": time.Now().Unix()})
				}
				last = st.ModTime()
			}
		}
	}
}

func oneLineGo(s string, max int) string {
	s = strings.Join(strings.Fields(s), " ")
	if len(s) > max {
		return strings.ToValidUTF8(s[:max-1], "") + "…" // the cut can be inside a character
	}
	return s
}
