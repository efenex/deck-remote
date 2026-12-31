package main

import (
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	webpush "github.com/SherClockHolmes/webpush-go"
)

// defaultPushSubject is the VAPID "sub" contact URI default. RFC 8292 §2.1
// blesses an https: URI as a valid subject, and Apple's web-push gateway
// REJECTS non-routable subjects (e.g. mailto:...@localhost) with 403
// BadJwtToken — which silently dropped every iOS push. An https: URL is
// accepted by Apple AND by FCM/Mozilla. Override via DECK_REMOTE_PUSH_SUBJECT.
const defaultPushSubject = "https://github.com/efenex/deck-remote"

// pushPrefs are the server-honored per-event + quiet-hours preferences. They are
// global (single-user tailnet daemon): the PWA shows them (GET /push/prefs) and changes one when
// its switch is tapped (POST /push/prefs with that switch only).
//
// Kind/pref mapping (the watcher's server vocabulary differs from the client's):
//   - server Kind "approval"/"question" <- client pref Approve (needs attention)
//   - server Kind "reply"    <- client pref Finished  (a settled reply)
//   - server Kind "stall"    <- client pref Stall      (a frozen/hung spinner)
//   - server Kind "file"     <- client pref Files      (a file the agent sent)
//
// The client's error/idle toggles stay client-only; the server honors
// approve + finished + stall + files + quiet-hours.
type pushPrefs struct {
	Approve    bool `json:"approve"`    // false suppresses Kind=="approval"
	Finished   bool `json:"finished"`   // false suppresses Kind=="reply"
	Stall      bool `json:"stall"`      // false suppresses Kind=="stall"
	Files      bool `json:"files"`      // false suppresses Kind=="file"
	QuietOn    bool `json:"quietOn"`    // gate the quiet-hours window
	QuietStart int  `json:"quietStart"` // minutes-from-midnight, local TZ; -1 = unset
	QuietEnd   int  `json:"quietEnd"`   // minutes-from-midnight, local TZ; -1 = unset
}

func defaultPushPrefs() pushPrefs {
	// Finished defaults OFF: by default only "needs you" events push — a permission
	// dialog (Approve) and a frozen/hung spinner (Stall). Per-completed-turn pings
	// are opt-in via the PWA "Turn completed" toggle.
	return pushPrefs{Approve: true, Finished: false, Stall: true, Files: true, QuietOn: false, QuietStart: -1, QuietEnd: -1}
}

// pushManager owns deck-remote's OWN Web Push: a VAPID keypair, the set of
// device subscriptions, and the sender. This is deliberately independent of
// agent-deck's push (which fires on agent-deck's unreliable status) — the
// watcher (watcher.go) drives this on reliable events (a reply settling, a real
// permission dialog appearing).
type pushManager struct {
	mu        sync.Mutex
	vapidPub  string
	vapidPriv string
	subject   string
	subs      map[string]*webpush.Subscription // endpoint -> subscription
	owners    map[string]subOwner              // endpoint -> the device that posted it
	subsPath  string
	prefs     pushPrefs
	prefsPath string
	focus     map[string]time.Time // subKey -> the app is in front there until then
	// Inbox (notifications.go).
	notifPath string
	notifs    []notification
	onNotify  func(notification)
	// Failed prompt notifications (push_retry.go).
	retryPath string
	retries   []*pushRetry
	// Prompts whose push waits (prompt_hold.go), by notification ID.
	holdKinds map[string]bool
	holds     map[string]*holdTimer
}

// subOwner says whose subscription it is, so that a revoke can end it.
type subOwner struct {
	Device string `json:"device,omitempty"` // device-token id, or sharedOwner
	Until  int64  `json:"until,omitempty"`  // no device known: dropped at this time (unix)
}

const (
	sharedOwner = "shared" // subscribed with the shared token: no device to revoke
	// ownerlessFor is how long a subscription from before owners were kept still gets
	// notices. A phone gives its own a new owner when the app starts; any revoke drops the
	// rest at once, because one of them can be the revoked device's.
	ownerlessFor = 72 * time.Hour
)

// savedSub is a line of deck-remote-subs.json.
type savedSub struct {
	webpush.Subscription
	subOwner
}

func newPushManager(dir, subject string) (*pushManager, error) {
	if subject == "" {
		subject = defaultPushSubject
	}
	pm := &pushManager{
		subject:   subject,
		subs:      map[string]*webpush.Subscription{},
		owners:    map[string]subOwner{},
		subsPath:  filepath.Join(dir, "deck-remote-subs.json"),
		prefs:     defaultPushPrefs(),
		prefsPath: filepath.Join(dir, "deck-remote-push-prefs.json"),
		notifPath: filepath.Join(dir, "deck-remote-notifications.json"),
		retryPath: filepath.Join(dir, "deck-remote-push-retry.json"),
	}
	if b, err := os.ReadFile(pm.prefsPath); err == nil {
		// A setting that is newer than the file keeps its default instead of reading as off.
		p := defaultPushPrefs()
		if json.Unmarshal(b, &p) == nil {
			pm.prefs = p
		}
	}
	vapidPath := filepath.Join(dir, "deck-remote-vapid.json")
	if b, err := os.ReadFile(vapidPath); err == nil {
		var v struct{ Public, Private string }
		if json.Unmarshal(b, &v) == nil {
			pm.vapidPub, pm.vapidPriv = v.Public, v.Private
		}
	}
	if pm.vapidPub == "" || pm.vapidPriv == "" {
		priv, pub, err := webpush.GenerateVAPIDKeys()
		if err != nil {
			return nil, err
		}
		pm.vapidPub, pm.vapidPriv = pub, priv
		b, _ := json.Marshal(map[string]string{"public": pub, "private": priv})
		_ = os.WriteFile(vapidPath, b, 0o600)
	}
	if b, err := os.ReadFile(pm.subsPath); err == nil {
		var arr []*savedSub
		if json.Unmarshal(b, &arr) == nil {
			for _, s := range arr {
				if s != nil && s.Endpoint != "" {
					if s.Device == "" && s.Until == 0 {
						s.Until = time.Now().Add(ownerlessFor).Unix()
					}
					pm.subs[s.Endpoint], pm.owners[s.Endpoint] = &s.Subscription, s.subOwner
				}
			}
			pm.expireSubsLocked()
			pm.saveSubsLocked()
		}
	}
	pm.loadNotifs()
	pm.loadRetries()
	pm.loadHolds()
	return pm, nil
}

func (pm *pushManager) saveSubsLocked() {
	arr := make([]savedSub, 0, len(pm.subs))
	for ep, s := range pm.subs {
		arr = append(arr, savedSub{*s, pm.owners[ep]})
	}
	b, _ := json.Marshal(arr)
	_ = os.WriteFile(pm.subsPath, b, 0o600)
}

func (pm *pushManager) addSub(s *webpush.Subscription) { pm.addSubFor(sharedOwner, s) }

// addSubFor stores a subscription for its device. The same phone paired again takes its
// subscription along.
func (pm *pushManager) addSubFor(device string, s *webpush.Subscription) {
	pm.mu.Lock()
	defer pm.mu.Unlock()
	pm.subs[s.Endpoint], pm.owners[s.Endpoint] = s, subOwner{Device: device}
	pm.saveSubsLocked()
}

// dropDevice removes a revoked device's subscriptions, and those of which nobody knows the device.
func (pm *pushManager) dropDevice(device string) int {
	pm.mu.Lock()
	defer pm.mu.Unlock()
	n := 0
	for ep, o := range pm.owners {
		if o.Device == device || o.Device == "" {
			delete(pm.subs, ep)
			delete(pm.owners, ep)
			n++
		}
	}
	pm.saveSubsLocked()
	return n
}

func (pm *pushManager) expireSubsLocked() {
	for ep, o := range pm.owners {
		if o.Until != 0 && time.Now().Unix() >= o.Until {
			log.Printf("push: dropping a subscription without a device endpoint=%s", shortEndpoint(ep))
			delete(pm.subs, ep)
			delete(pm.owners, ep)
		}
	}
}

// focusWindow is how long after its last sign of life a device counts as looked at.
const focusWindow = 30 * time.Second

// setFocus notes that the app came to the front, or left it, on the device with this subscription.
func (pm *pushManager) setFocus(endpoint string, focused bool) {
	pm.mu.Lock()
	defer pm.mu.Unlock()
	if focused && pm.subs[endpoint] != nil {
		if pm.focus == nil {
			pm.focus = map[string]time.Time{}
		}
		pm.focus[subKey(endpoint)] = time.Now().Add(focusWindow)
	} else {
		delete(pm.focus, subKey(endpoint))
	}
}

// focusedUntil: until then the operator is looking at that very device (subKey), so it gets no
// notice; the others do. Zero when it is not in front.
func (pm *pushManager) focusedUntil(key string) time.Time {
	pm.mu.Lock()
	defer pm.mu.Unlock()
	return pm.focus[key]
}

func (pm *pushManager) hasSubs() bool {
	pm.mu.Lock()
	defer pm.mu.Unlock()
	pm.expireSubsLocked() // the watcher asks before every sweep
	return len(pm.subs) > 0
}

func (pm *pushManager) savePrefsLocked() {
	b, _ := json.Marshal(pm.prefs)
	_ = os.WriteFile(pm.prefsPath, b, 0o600)
}

func (pm *pushManager) setPrefs(p pushPrefs) {
	pm.mu.Lock()
	defer pm.mu.Unlock()
	pm.prefs = p
	pm.savePrefsLocked()
}

// changePrefs lays the fields of a JSON object over the current settings.
func (pm *pushManager) changePrefs(body []byte) error {
	pm.mu.Lock()
	defer pm.mu.Unlock()
	p := pm.prefs
	if err := json.Unmarshal(body, &p); err != nil {
		return err
	}
	pm.prefs = p
	pm.savePrefsLocked()
	return nil
}

// inQuiet reports whether the minute-of-day `cur` falls inside the configured
// quiet-hours window. It is PURE (takes cur) so it is unit-testable without a
// clock. A start>end window wraps over midnight (e.g. 22:00–07:00 ->
// [start,1440)∪[0,end]). An unset (-1) or zero-width (start==end) window never
// suppresses, so a half-configured pref can't cause a 24h blackout.
func inQuiet(p pushPrefs, cur int) bool {
	if !p.QuietOn || p.QuietStart < 0 || p.QuietEnd < 0 || p.QuietStart == p.QuietEnd {
		return false
	}
	if p.QuietStart < p.QuietEnd { // same-day window
		return cur >= p.QuietStart && cur < p.QuietEnd
	}
	// overnight wrap
	return cur >= p.QuietStart || cur < p.QuietEnd
}

// allow reports whether a payload of the given Kind should be delivered right
// now, honoring quiet-hours and the per-event toggles. Kind "test" (and any
// unknown kind) is always allowed past the per-event filter — only quiet-hours
// could gate it, and the test endpoint bypasses allow() entirely anyway.
func (pm *pushManager) allow(kind string) bool {
	pm.mu.Lock()
	p := pm.prefs
	pm.mu.Unlock()
	now := time.Now()
	if inQuiet(p, now.Hour()*60+now.Minute()) {
		return false
	}
	switch kind {
	case "approval", "question":
		return p.Approve
	case "reply":
		return p.Finished
	case "stall":
		return p.Stall
	case "file":
		return p.Files
	default:
		return true
	}
}

// shortEndpoint returns scheme+host of a push endpoint so logs don't leak the
// per-device secret in the endpoint path. Falls back to a truncated string.
func shortEndpoint(ep string) string {
	if u, err := url.Parse(ep); err == nil && u.Host != "" {
		return u.Scheme + "://" + u.Host
	}
	if len(ep) > 40 {
		return ep[:40]
	}
	return ep
}

type pushPayload struct {
	prompt    attentionInfo // inbox identity, never sent to the push gateway
	wire      string        // body for the push service when it must not get Body; "" = a preview of Body
	Title     string        `json:"title"`
	Body      string        `json:"body"`
	SessionID string        `json:"sessionId"`
	Kind      string        `json:"kind"` // "reply" | "approval" | "question" | "stall"
	// ID is the inbox entry this push records; URL deep-links a tap to it.
	ID  string `json:"id,omitempty"`
	URL string `json:"url,omitempty"`
	// File is the SendUserFile card of a "file" push (inbox only, never on the wire).
	File *sentCard `json:"-"`
	// transcript is the id of the transcript that File was read from (inbox only).
	transcript string
}

// sendResult is the per-subscription outcome of a delivery attempt, surfaced by
// the test endpoint so the user can diagnose gateway rejections.
type sendResult struct {
	Endpoint string `json:"endpoint"`
	Status   int    `json:"status"`
	Err      string `json:"error,omitempty"`
}

// send delivers a payload to every subscription, applying per-device foreground
// suppression and the per-event/quiet-hours filter (allow). The actual delivery
// and per-sub logging/pruning live in sendTo, which the test endpoint calls
// directly to BYPASS both gates (so the user can test while foregrounded).
func (pm *pushManager) send(p pushPayload) {
	if !pm.allow(p.Kind) {
		return
	}
	// Into the inbox first, full body intact: a device in the foreground only
	// misses the OS notification, not the record.
	pm.deliver(p, pm.record(p))
}

// A fast probe can already resolve the recorded card while delivery blocks.
func (pm *pushManager) deliver(p pushPayload, n notification) {
	if pm.onNotify != nil {
		pm.onNotify(n)
	}
	if n.held() {
		return // the card is there; its push follows from runHolds
	}
	if n.PromptID != "" && n.openPrompt() {
		pm.sendPrompt(n) // tried again while the prompt is open (push_retry.go)
		return
	}
	p.ID, p.URL = n.ID, "/?notif="+n.ID
	pm.mu.Lock()
	var subs []*webpush.Subscription
	for ep, s := range pm.subs {
		if !time.Now().Before(pm.focus[subKey(ep)]) {
			subs = append(subs, s)
		}
	}
	pm.mu.Unlock()
	_ = pm.sendEach(p, subs)
}

// pushHTTPClient bounds each push request. Delivery runs inside the watcher
// sweep, so a push service that accepts the connection and never answers
// would otherwise stall every session's watcher with it.
var pushHTTPClient = &http.Client{Timeout: 10 * time.Second}

// sendTo delivers a payload to every subscription unconditionally (no
// suppression, no prefs), pruning dead subs (404/410) and logging every non-2xx
// status + body and every transport error via the std logger. It returns the
// per-subscription results.
func (pm *pushManager) sendTo(p pushPayload) []sendResult {
	pm.mu.Lock()
	subs := make([]*webpush.Subscription, 0, len(pm.subs))
	for _, s := range pm.subs {
		subs = append(subs, s)
	}
	pm.mu.Unlock()
	return pm.sendEach(p, subs)
}

func (pm *pushManager) sendEach(p pushPayload, subs []*webpush.Subscription) []sendResult {
	body := p.wireBody()
	results := make([]sendResult, 0, len(subs))
	var dead []string
	for _, s := range subs {
		short := shortEndpoint(s.Endpoint)
		res := pm.sendOne(body, s)
		switch {
		case res.ok():
			// delivered
		case res.gone():
			log.Printf("push: subscription gone (%d) endpoint=%s — pruning", res.Status, short)
			dead = append(dead, s.Endpoint)
		case res.Status == 0:
			log.Printf("push: transport error endpoint=%s: %s", short, res.Err)
		default:
			log.Printf("push: non-2xx %d endpoint=%s body=%q", res.Status, short, res.Err)
		}
		results = append(results, res)
	}
	pm.dropSubs(dead)
	return results
}

// wireBody is what the push service gets: a preview, because services cap
// payloads (~4 KB) and the OS truncates anyway. The full body is in the inbox.
func (p pushPayload) wireBody() []byte {
	if p.wire != "" {
		p.Body = p.wire
	}
	p.Body = preview(p.Body, 140)
	b, _ := json.Marshal(p)
	return b
}

func (r sendResult) ok() bool { return r.Status/100 == 2 }

// gone: the service says this subscription no longer exists.
func (r sendResult) gone() bool {
	return r.Status == http.StatusNotFound || r.Status == http.StatusGone
}

// sendOne makes one delivery attempt and logs nothing.
func (pm *pushManager) sendOne(body []byte, s *webpush.Subscription) sendResult {
	res := sendResult{Endpoint: shortEndpoint(s.Endpoint)}
	resp, err := webpush.SendNotification(body, s, &webpush.Options{
		Subscriber:      pm.subject,
		VAPIDPublicKey:  pm.vapidPub,
		VAPIDPrivateKey: pm.vapidPriv,
		TTL:             60,
		HTTPClient:      pushHTTPClient,
	})
	if err != nil {
		// url.Error repeats the full endpoint, which is the device's secret.
		var ue *url.Error
		if errors.As(err, &ue) {
			err = ue.Err
		}
		res.Err = err.Error()
		return res
	}
	defer resp.Body.Close()
	res.Status = resp.StatusCode
	rb, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
	if !res.ok() && !res.gone() {
		res.Err = strings.TrimSpace(string(rb))
	}
	return res
}

func (pm *pushManager) dropSubs(endpoints []string) {
	if len(endpoints) == 0 {
		return
	}
	pm.mu.Lock()
	defer pm.mu.Unlock()
	for _, e := range endpoints {
		delete(pm.subs, e)
		delete(pm.owners, e)
	}
	pm.saveSubsLocked()
}

// --- HTTP handlers (deck-remote's own push API; the PWA uses these, not
// agent-deck's, so push fires on reliable events) ---

func (s *server) handlePushConfig(w http.ResponseWriter, r *http.Request) {
	// Return both publicKey (legacy) and vapidPublicKey (the client tolerates
	// either) plus the active subject for diagnostics.
	writeJSON(w, http.StatusOK, map[string]any{
		"enabled":        true,
		"publicKey":      s.push.vapidPub,
		"vapidPublicKey": s.push.vapidPub,
		"subject":        s.push.subject,
	})
}

// handlePushTest fires a test payload to all subs and returns the per-sub
// gateway status codes/errors so the user can diagnose delivery. It bypasses
// foreground suppression AND per-event/quiet-hours prefs on purpose (the whole
// point is to test while the app is open).
func (s *server) handlePushTest(w http.ResponseWriter, r *http.Request) {
	p := pushPayload{Title: "deck-remote test", Body: "If you can read this, push works.", Kind: "test"}
	res := s.push.sendTo(p)
	writeJSON(w, http.StatusOK, map[string]any{"sent": len(res), "results": res})
}

// handlePushNotify delivers an arbitrary caller-supplied notification (local
// watchdogs, build scripts, cron jobs) through the same pipeline as watcher
// events. Unlike the test endpoint it goes through pm.send, so foreground
// suppression and quiet-hours still apply — automation can't spam a
// foregrounded or sleeping user. Kind defaults to "notify", which passes the
// per-event filter (unknown kinds are always allowed); callers may pass a
// known kind ("stall", "reply", …) to opt into that kind's pref toggle.
func (s *server) handlePushNotify(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Title     string `json:"title"`
		Body      string `json:"body"`
		Kind      string `json:"kind"`
		SessionID string `json:"sessionId"`
	}
	if err := json.NewDecoder(r.Body).Decode(&b); err != nil || strings.TrimSpace(b.Title) == "" {
		httpError(w, http.StatusBadRequest, "title is required")
		return
	}
	if b.Kind == "" {
		b.Kind = "notify"
	}
	p := pushPayload{Title: b.Title, Body: b.Body, SessionID: b.SessionID, Kind: b.Kind}
	if b.SessionID != "" && (b.Kind == "approval" || b.Kind == "question") {
		if s.push.allow(b.Kind) {
			// Don't let an in-flight older capture retire a just-arrived external card.
			a := s.attn.session(b.SessionID)
			if !a.lock(r.Context()) {
				return
			}
			n := s.push.record(p)
			a.unlock()
			s.push.deliver(p, n)
		}
	} else {
		s.push.send(p)
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// handlePushPrefs changes the server-honored per-event + quiet-hours prefs that the body names;
// the others stay. They hold for every device, so this needs the act right, like an approval.
// Times are minutes-from-midnight in the daemon's local TZ.
func (s *server) handlePushPrefs(w http.ResponseWriter, r *http.Request) {
	if device, reason := s.towerActionOK(r); reason != "" {
		s.towerLog(map[string]any{"action": r.URL.Path, "allowed": false, "device": device, "login": tsLogin(r), "reason": reason})
		httpError(w, http.StatusForbidden, "changing notification settings needs an act-capable device token and the operator's identity: "+reason)
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, 4096))
	if err == nil {
		err = s.push.changePrefs(body)
	}
	if err != nil {
		httpError(w, http.StatusBadRequest, "invalid prefs")
		return
	}
	s.handlePushPrefsGet(w, r)
}

// GET /api/rc/push/prefs — the settings in force, for display.
func (s *server) handlePushPrefsGet(w http.ResponseWriter, r *http.Request) {
	s.push.mu.Lock()
	p := s.push.prefs
	s.push.mu.Unlock()
	writeJSON(w, http.StatusOK, p)
}

func (s *server) handlePushSubscribe(w http.ResponseWriter, r *http.Request) {
	var sub webpush.Subscription
	if err := json.NewDecoder(r.Body).Decode(&sub); err != nil || sub.Endpoint == "" {
		httpError(w, http.StatusBadRequest, "invalid subscription")
		return
	}
	// Push gateways are always https; reject anything else so an authenticated
	// caller can't enroll an arbitrary endpoint the watcher/test would POST to.
	if u, err := url.Parse(sub.Endpoint); err != nil || u.Scheme != "https" || u.Host == "" {
		httpError(w, http.StatusBadRequest, "endpoint must be an https URL")
		return
	}
	owner := sharedOwner
	if tok := bearer(r); !subtleConstantEq(tok, s.cfg.token) {
		dt, ok := s.tokens.find(tok)
		if !ok {
			httpError(w, http.StatusUnauthorized, "unauthorized")
			return
		}
		owner = dt.ID
	}
	s.push.addSubFor(owner, &sub)
	if _, ok := s.tokens.byID(owner); !ok && owner != sharedOwner {
		s.push.dropDevice(owner) // revoked while this request ran
		httpError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *server) handlePushPresence(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Focused  bool   `json:"focused"`
		Endpoint string `json:"endpoint"` // this device's own subscription; without one there is nothing to hold back
	}
	_ = json.NewDecoder(r.Body).Decode(&b)
	s.push.setFocus(b.Endpoint, b.Focused)
	w.WriteHeader(http.StatusNoContent)
}
