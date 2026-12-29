package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"log"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	webpush "github.com/SherClockHolmes/webpush-go"
)

// A prompt notification the push service did not accept is tried again, per
// device, while that prompt is still open. The queue is on disk before the first
// attempt, so a restart continues it. Nothing here answers a prompt: before each
// new attempt the session is read once, the same read as GET /api/rc/attention.
//
// Only prompt cards from the watcher queue. A reply, stall or file has no "still
// open" to check, so a late copy could be stale news; those stay one attempt,
// with the full text in the Inbox.

// pushPauses are the waits after each failed attempt; when they run out, the
// notification is given up. Claude blocks some prompts itself after 2 minutes, so
// most attempts fall inside that.
var pushPauses = []time.Duration{10 * time.Second, 30 * time.Second, 90 * time.Second, 5 * time.Minute}

const pushRetryTick = 2 * time.Second

// firstRoundMax is how long after the prompt was read the first round may still send.
var firstRoundMax = 2 * time.Second

type pushRetry struct {
	Notif string `json:"notif"`          // inbox entry
	Sub   string `json:"sub"`            // subKey of the device; the endpoint itself is a secret
	Tries int    `json:"tries"`          // attempts used, sent or not
	Next  int64  `json:"next"`           // unix ms
	Last  string `json:"last,omitempty"` // why the last attempt failed, for the final log line
	host  string
	busy  bool // an attempt is running
}

func subKey(endpoint string) string {
	h := sha256.Sum256([]byte(endpoint))
	return hex.EncodeToString(h[:8])
}

func (pm *pushManager) loadRetries() {
	b, err := os.ReadFile(pm.retryPath)
	if err != nil {
		return
	}
	var rs []*pushRetry
	if err := json.Unmarshal(b, &rs); err != nil {
		log.Printf("push: ignoring unreadable %s: %v", pm.retryPath, err)
		return
	}
	latest := time.Now().Add(pushPauses[len(pushPauses)-1]).UnixMilli()
	for _, r := range rs {
		if r != nil {
			// The file can be damaged: a wrong number costs at most an attempt or a pause.
			r.Tries = min(max(r.Tries, 0), len(pushPauses))
			r.Next = min(r.Next, latest)
			pm.retries = append(pm.retries, r)
		}
	}
}

func (pm *pushManager) saveRetriesLocked() {
	b, _ := json.Marshal(pm.retries)
	tmp := pm.retryPath + ".tmp"
	err := os.WriteFile(tmp, b, 0o600)
	if err == nil {
		err = os.Rename(tmp, pm.retryPath)
	}
	if err != nil {
		log.Printf("push: save retries: %v", err)
	}
}

// sendPrompt queues a prompt's notification for every device and makes the first
// attempt at once.
func (pm *pushManager) sendPrompt(n notification) {
	mine := pm.queuePrompt(n)
	start := time.Now()
	for i, r := range mine {
		if until := pm.focusedUntil(r.Sub); time.Now().Before(until) {
			pm.holdUntil(r, until) // the app is in front there; still open then: sent then
			continue
		}
		if i > 0 && time.Since(start) > firstRoundMax {
			// A slow device: the prompt can be answered by now, and the sweep that
			// would notice is waiting for us. The retry loop looks first.
			pm.mu.Lock()
			r.busy = false
			pm.mu.Unlock()
			continue
		}
		pm.attempt(r, time.Now)
	}
}

// releasePrompt is sendPrompt for a prompt whose push waited (prompt_hold.go). No sweep
// waits for it, so every device gets its first attempt, however slow another one is.
func (pm *pushManager) releasePrompt(n notification) {
	var wg sync.WaitGroup
	for _, r := range pm.queuePrompt(n) {
		if until := pm.focusedUntil(r.Sub); time.Now().Before(until) {
			pm.holdUntil(r, until)
			continue
		}
		wg.Go(func() { pm.attempt(r, time.Now) })
	}
	wg.Wait()
}

// queuePrompt puts a prompt's notification on the queue for every device, on disk too.
func (pm *pushManager) queuePrompt(n notification) (mine []*pushRetry) {
	pm.mu.Lock()
	defer pm.mu.Unlock()
	for ep := range pm.subs {
		mine = append(mine, &pushRetry{Notif: n.ID, Sub: subKey(ep), Next: time.Now().UnixMilli(), host: shortEndpoint(ep), busy: true})
	}
	if len(mine) > 0 {
		pm.retries = append(pm.retries, mine...)
		pm.saveRetriesLocked()
	}
	pm.endHoldLocked(n.ID, holdSent, time.Now()) // queued on disk first: a restart in between sends it once
	return mine
}

// holdUntil puts r back without using up a try.
func (pm *pushManager) holdUntil(r *pushRetry, until time.Time) {
	pm.mu.Lock()
	defer pm.mu.Unlock()
	r.Next = until.UnixMilli()
	r.busy = false
	pm.saveRetriesLocked()
}

// attempt sends r once and settles it: done, given up, or waiting for its next turn.
func (pm *pushManager) attempt(r *pushRetry, now func() time.Time) {
	pm.mu.Lock()
	var sub *webpush.Subscription
	for ep, s := range pm.subs {
		if subKey(ep) == r.Sub {
			sub, r.host = s, shortEndpoint(ep)
		}
	}
	pm.mu.Unlock()
	n, ok := pm.notif(r.Notif)
	switch {
	case sub == nil:
		pm.giveUp(r, "the device is no longer subscribed")
		return
	case !ok || !n.openPrompt(): // it may have closed while another device was being tried
		pm.giveUp(r, "the prompt is no longer open")
		return
	}
	res := pm.sendOne(cardPayload(n).wireBody(), sub)
	switch {
	case res.ok():
		if r.Tries > 0 {
			log.Printf("push: delivered at try %d notification=%s endpoint=%s", r.Tries+1, r.Notif, r.host)
		}
		pm.settle(r)
	case res.gone():
		pm.dropSubs([]string{sub.Endpoint})
		pm.giveUp(r, "subscription gone, removed")
	default:
		why := res.Err
		if res.Status != 0 {
			why = strings.TrimSpace("HTTP " + strconv.Itoa(res.Status) + " " + why)
		}
		pm.postpone(r, why, now())
	}
}

// cardPayload rebuilds a prompt's push from its Inbox card, so a later attempt
// carries exactly what the first one did.
func cardPayload(n notification) pushPayload {
	p := pushPayload{Title: n.Title, Body: n.Body, SessionID: n.SessionID, Kind: n.Kind, ID: n.ID, URL: "/?notif=" + n.ID}
	if n.Kind == "question" {
		p.wire = questionWireBody
	}
	return p
}

// settle takes r off the queue. A sent notification is never sent again.
func (pm *pushManager) settle(r *pushRetry) {
	pm.mu.Lock()
	defer pm.mu.Unlock()
	kept := pm.retries[:0]
	for _, x := range pm.retries {
		if x != r {
			kept = append(kept, x)
		}
	}
	clear(pm.retries[len(kept):])
	pm.retries = kept
	pm.saveRetriesLocked()
}

// giveUp is the one place that logs a notification that did not arrive.
func (pm *pushManager) giveUp(r *pushRetry, why string) {
	pm.settle(r)
	if r.Last != "" && r.Last != why {
		why += "; last error: " + r.Last
	}
	log.Printf("push: not delivered notification=%s endpoint=%s tries=%d: %s", r.Notif, r.host, r.Tries, why)
}

func (pm *pushManager) postpone(r *pushRetry, why string, now time.Time) {
	pm.mu.Lock()
	r.Tries++
	r.Last = preview(why, 200)
	last := r.Tries > len(pushPauses)
	if !last {
		r.Next = now.Add(pushPauses[r.Tries-1]).UnixMilli()
		r.busy = false
		pm.saveRetriesLocked()
	}
	pm.mu.Unlock()
	if last {
		pm.giveUp(r, r.Last)
	}
}

func (pm *pushManager) dueRetries(now time.Time) []*pushRetry {
	pm.mu.Lock()
	defer pm.mu.Unlock()
	var due []*pushRetry
	for _, r := range pm.retries {
		if !r.busy && r.Next <= now.UnixMilli() {
			r.busy = true
			due = append(due, r)
		}
	}
	return due
}

func (s *server) runPushRetries(ctx context.Context) {
	t := time.NewTicker(pushRetryTick)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			s.retryPushes(ctx, time.Now)
		}
	}
}

// retryPushes makes every attempt that is due.
func (s *server) retryPushes(ctx context.Context, now func() time.Time) {
	for _, r := range s.push.dueRetries(now()) {
		n, ok := s.push.notif(r.Notif)
		if ok && n.openPrompt() && s.push.allow(n.Kind) {
			if until := s.push.focusedUntil(r.Sub); now().Before(until) {
				s.push.holdUntil(r, until)
				continue
			}
		}
		onScreen := false
		if ok && n.openPrompt() {
			// Once per device, not per round: the previous device can have taken 10 s.
			onScreen = s.promptOnScreen(ctx, n)
			n, ok = s.push.notif(n.ID) // that read may have closed the card
		}
		if ctx.Err() != nil {
			return // shutting down: the queue on disk carries on after the restart
		}
		switch {
		case !ok || !n.openPrompt():
			s.push.giveUp(r, "the prompt is no longer open")
		case !s.push.allow(n.Kind):
			s.push.giveUp(r, "switched off or quiet hours")
		case !onScreen:
			s.push.postpone(r, "could not confirm that the prompt is still open", now())
		default:
			s.push.attempt(r, now)
		}
	}
}

// promptOnScreen reads the session now and reports whether it shows this very
// prompt. An unresolved card is not enough: after a restart, or with an
// unreadable pane, it only means that nobody knows.
func (s *server) promptOnScreen(ctx context.Context, n notification) bool {
	pctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	se, err := s.findSession(pctx, n.SessionID)
	if err != nil {
		return false
	}
	info := s.probeAttention(pctx, se)
	return info.Pending && !info.Unavailable && n.shows(info)
}
