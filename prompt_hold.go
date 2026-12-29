package main

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode"
)

// A prompt of a kind that tower may answer waits a moment before the phone hears
// of it. Its card is in the Inbox at once and works as always; only the push waits.
//
//   - Off unless --hold-kinds names a kind, and only kinds in holdableKinds can be
//     named. Every other prompt never comes here.
//   - After holdWait the push goes out, unless the prompt is provably gone. Tower
//     may claim a held prompt once: then it goes out before holdMax has passed.
//   - A hold ends in two ways: sent, or the prompt is closed. When another prompt has
//     taken its place without a proof that it is gone, it waits on until holdMax and
//     then goes out too. Only the operator's own setting (quiet hours, notifications
//     off) keeps it longer; it goes out when that ends.
//   - Doubt means send. That is the opposite of push_retry.go, where doubt means
//     wait: there the phone was already tried, here nobody has been told yet.
//   - The clock is this process's own. After a restart whatever was held is due.
//
// Nothing here answers a prompt.

const (
	holdWait = 90 * time.Second
	holdMax  = 3 * time.Minute
	holdRead = 4 * time.Second // the last look at the session before the push
	holdTick = time.Second
	holdLast = holdMax - holdRead - 2*holdTick // from here the push itself still starts before holdMax
)

// holdWorktree is Claude Code asking to move a session into a worktree that is not
// under .claude/worktrees/ of the repository its shell is in.
const holdWorktree = "worktree"

// holdableKinds is closed on purpose: the config picks from it and cannot add to it.
var holdableKinds = map[string]bool{holdWorktree: true}

func parseHoldKinds(list string) map[string]bool {
	kinds := map[string]bool{}
	for _, k := range strings.Split(list, ",") {
		if k = strings.TrimSpace(k); k == "" {
			continue
		}
		if !holdableKinds[k] {
			log.Printf("hold: ignoring unknown kind %q in --hold-kinds", k)
			continue
		}
		kinds[k] = true
	}
	return kinds
}

// The whole dialog, first word to last. The two paths are the only parts that may
// differ: with one unknown word anywhere it is another prompt, and goes out at once.
var worktreeDialogText = regexp.MustCompile(`^Tool use ` +
	`Creates an isolated worktree \(via git or configured hooks\) and switches the session into it ` +
	`╌ Entering worktree\([^()]+\) ╌ ` +
	`permission-root relocation to "[^"]+" — a model-supplied worktree outside \.claude/worktrees/ ` +
	`Do you want to proceed\? (?:❯ )?1\. Yes (?:❯ )?2\. No ` +
	`tab to amend (?:· ctrl\+x r to report unwanted prompt )?· esc to cancel$`)

// claudeHoldKind names the holdable kind of a dialog, "" for every other one. A
// request that is not wholly on the screen, or that Claude will close by itself,
// is never held.
func claudeHoldKind(dialog claudeDialogText, countdown bool) string {
	if !dialog.whole || countdown { // whole: both edges were found, and nothing between them is left out
		return ""
	}
	var words []string
	for _, l := range strings.Split(dialog.text, "\n") {
		if row := dialogRow(l); strings.Trim(row, "╌") == "" && row != "" {
			words = append(words, "╌")
		} else if strings.Trim(row, "─") != "" {
			words = append(words, strings.Fields(row)...)
		}
	}
	if worktreeDialogText.MatchString(strings.Join(words, " ")) {
		return holdWorktree
	}
	return ""
}

// promptHold is the hold as the card tells it. It is replaced, never changed: copies
// of a notification share it.
type promptHold struct {
	Kind  string `json:"kind"`
	Until int64  `json:"until"`           // unix ms: when the phone hears of it
	Grant string `json:"grant,omitempty"` // set by tower's claim
	End   string `json:"end,omitempty"`   // holdSent or holdClosed; "" = waiting
	After int64  `json:"after,omitempty"` // ms from the first sighting to End
}

const (
	holdSent   = "sent"   // handed to the push queue
	holdClosed = "closed" // answered or gone: no push
)

func (n notification) held() bool { return n.Hold != nil && n.Hold.End == "" }

// holdTimer is the wait of one request. A resize draws the request anew and gives it
// another card; the cards then share the timer, its claim and its one push.
type holdTimer struct {
	cards   []string  // notification IDs, oldest first
	since   time.Time // zero: due at once
	claimed bool
	hurry   bool   // may not wait any longer
	away    bool   // was due, but another prompt with its own card was on top
	busy    bool   // its release is under way
	text    uint64 // the request without its line breaks
}

func (t *holdTimer) due(now time.Time) bool {
	if t.claimed || t.away {
		return t.hurry || t.past(holdLast, now)
	}
	return t.hurry || t.past(holdWait, now)
}

func (t *holdTimer) past(limit time.Duration, now time.Time) bool {
	return eitherClock(limit, now.Sub(t.since), now.Round(0).Sub(t.since.Round(0)))
}

// eitherClock: the wall clock can be set back, and the other one stands still while the
// machine sleeps. Whichever says that the time is over is believed.
func eitherClock(limit, ran, wall time.Duration) bool { return ran >= limit || wall >= limit }

// promptWords is the request without spaces and lines, which a resize moves around.
func promptWords(text string) uint64 {
	return hashStr(strings.Map(func(r rune) rune {
		if unicode.IsSpace(r) || strings.ContainsRune("│─╌╭╮╰╯━", r) {
			return -1
		}
		return r
	}, text))
}

// startHoldLocked decides about a new card, before it is stored.
func (pm *pushManager) startHoldLocked(n *notification, info attentionInfo, now time.Time) {
	if n.PromptID == "" || !n.openPrompt() || info.hold == "" || !pm.holdKinds[info.hold] {
		return
	}
	if pm.holds == nil {
		pm.holds = map[string]*holdTimer{}
	}
	text := promptWords(info.Text)
	for _, o := range pm.notifs {
		if t := pm.holds[o.ID]; t != nil && o.SessionID == n.SessionID && o.Pane == n.Pane && o.held() && o.openPrompt() && t.text == text {
			t.cards = append(t.cards, n.ID)
			t.away = false
			pm.holds[n.ID], n.Hold = t, o.Hold
			return
		}
	}
	t := &holdTimer{cards: []string{n.ID}, since: now, text: text}
	if !info.firstSeen.IsZero() {
		t.since = info.firstSeen
	}
	pm.holds[n.ID] = t
	n.Hold = &promptHold{Kind: info.hold, Until: t.since.Add(holdWait).UnixMilli()}
}

// loadHolds makes everything that was held before a restart due, claims included.
func (pm *pushManager) loadHolds() {
	queued := map[string]bool{}
	for _, r := range pm.retries {
		queued[r.Notif] = true
	}
	pm.holds = map[string]*holdTimer{}
	for _, n := range pm.notifs {
		if !n.held() {
			continue
		}
		if queued[n.ID] { // the restart came between the two files
			pm.endHoldLocked(n.ID, holdSent, time.Now())
			continue
		}
		pm.holds[n.ID] = &holdTimer{cards: []string{n.ID}}
	}
}

// endHoldLocked ends the hold of a card and of the others that share it; without a
// hold it does nothing.
func (pm *pushManager) endHoldLocked(id, how string, now time.Time) {
	ids := []string{id}
	if t := pm.holds[id]; t != nil {
		ids = t.cards
	}
	changed := false
	for i := range pm.notifs {
		n := &pm.notifs[i]
		if !slices.Contains(ids, n.ID) || !n.held() {
			continue
		}
		h := *n.Hold
		h.End, h.After = how, max(0, now.UnixMilli()-n.At)
		n.Hold, changed = &h, true
	}
	for _, id := range ids {
		delete(pm.holds, id)
	}
	if changed {
		_ = pm.saveNotifsLocked()
	}
}

// closeHold ends a hold whose cards are all closed. If one is open after all, the
// hold goes on.
func (pm *pushManager) closeHold(t *holdTimer, now time.Time) bool {
	pm.mu.Lock()
	defer pm.mu.Unlock()
	if len(pm.openCardsLocked(t)) > 0 {
		t.busy = false
		return false
	}
	pm.endHoldLocked(t.cards[0], holdClosed, now)
	return true
}

// keepHold puts a hold back that was due but cannot go out now.
func (pm *pushManager) keepHold(t *holdTimer, away bool) {
	pm.mu.Lock()
	defer pm.mu.Unlock()
	t.busy, t.away = false, away
}

// seenHold notes that a prompt with a card is on the screen. hurry: it no longer
// looks like one that may wait.
func (pm *pushManager) seenHold(prompt string, hurry bool) {
	pm.mu.Lock()
	defer pm.mu.Unlock()
	if len(pm.holds) == 0 {
		return
	}
	for _, n := range pm.notifs {
		if t := pm.holds[n.ID]; t != nil && n.PromptID == prompt {
			t.away = false
			t.hurry = t.hurry || hurry
		}
	}
}

func (pm *pushManager) openCardsLocked(t *holdTimer) (open []notification) {
	for _, n := range pm.notifs {
		if n.openPrompt() && slices.Contains(t.cards, n.ID) {
			open = append(open, n)
		}
	}
	return open
}

func (pm *pushManager) openCards(t *holdTimer) []notification {
	pm.mu.Lock()
	defer pm.mu.Unlock()
	return pm.openCardsLocked(t)
}

// dueHolds takes the holds that are over, or whose prompt closed while waiting.
func (pm *pushManager) dueHolds(now time.Time) (due []*holdTimer) {
	allowed := pm.allow("approval")
	pm.mu.Lock()
	defer pm.mu.Unlock()
	for _, t := range pm.holds {
		if t.busy {
			continue // also the second card of one that was just taken
		}
		if allowed && t.due(now) || len(pm.openCardsLocked(t)) == 0 {
			t.busy = true
			due = append(due, t)
		}
	}
	return due
}

// claimHold marks a held prompt as tower's, once. The reason is "" when it did.
func (pm *pushManager) claimHold(session, prompt, grant string) (notification, string) {
	pm.mu.Lock()
	defer pm.mu.Unlock()
	for _, n := range pm.notifs {
		if n.SessionID != session || prompt == "" || n.PromptID != prompt || !n.openPrompt() || n.Hold == nil {
			continue
		}
		t := pm.holds[n.ID]
		switch {
		case n.Hold.Grant != "":
			return n, "already claimed"
		case t == nil || t.busy || t.hurry:
			return n, "the phone already has it"
		}
		t.claimed = true
		h := *n.Hold
		h.Grant, h.Until = grant, t.since.Add(holdMax).UnixMilli()
		for i := range pm.notifs {
			if slices.Contains(t.cards, pm.notifs[i].ID) {
				pm.notifs[i].Hold = &h
			}
		}
		_ = pm.saveNotifsLocked()
		n.Hold = &h
		return n, ""
	}
	return notification{}, "no held prompt in this session"
}

func (s *server) runHolds(ctx context.Context) {
	t := time.NewTicker(holdTick)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			s.releaseHolds(ctx, time.Now)
		}
	}
}

// releaseHolds settles every hold that is due, each on its own: one slow session
// or push service keeps no other prompt waiting. The channel closes when all are done.
func (s *server) releaseHolds(ctx context.Context, now func() time.Time) <-chan struct{} {
	due := s.push.dueHolds(now())
	all := make(chan struct{})
	each := make(chan struct{}, len(due))
	for _, t := range due {
		go func() {
			s.releaseHold(ctx, t, now)
			each <- struct{}{}
		}()
	}
	go func() {
		for range due {
			<-each
		}
		close(all)
	}()
	return all
}

func (s *server) releaseHold(ctx context.Context, t *holdTimer, now func() time.Time) {
	var info attentionInfo
	cards := s.push.openCards(t)
	if len(cards) > 0 {
		info = s.lookAgain(ctx, cards[len(cards)-1])
		cards = s.push.openCards(t) // that look may have closed one
	}
	if ctx.Err() != nil {
		return // shutting down: the cards still say "held", so the next start sends them
	}
	if len(cards) == 0 {
		if s.push.closeHold(t, now()) {
			if n, ok := s.push.notif(t.cards[len(t.cards)-1]); ok {
				log.Printf("hold: not sent notification=%s session=%s kind=%s claim=%q after=%ds by=%q", n.ID, n.SessionID, n.Hold.Kind, n.Hold.Grant, n.Hold.After/1000, n.ResolvedBy)
			}
			s.publishCards(t)
		}
		return
	}
	n, onScreen := cards[len(cards)-1], false
	for _, c := range cards {
		if c.shows(info) {
			n, onScreen = c, true
		}
	}
	switch {
	case !onScreen && !t.past(holdLast, now()) && s.push.hasOpenCard(n, info):
		s.push.keepHold(t, true) // until it is back (seenHold) or holdMax
	case !s.push.allow(n.Kind):
		s.push.keepHold(t, false) // dueHolds takes it when notifications are on again
	default:
		log.Printf("hold: over, sending notification=%s session=%s claim=%q", n.ID, n.SessionID, n.Hold.Grant)
		s.push.releasePrompt(n)
		s.publishCards(t)
	}
}

// hasOpenCard: info is another prompt in n's own pane, and it has a card of its own.
func (pm *pushManager) hasOpenCard(n notification, info attentionInfo) bool {
	if !info.Pending || info.Unavailable || info.pane != n.Pane {
		return false
	}
	pm.mu.Lock()
	defer pm.mu.Unlock()
	for _, o := range pm.notifs {
		if o.ID != n.ID && o.SessionID == n.SessionID && o.openPrompt() && o.shows(info) {
			return true
		}
	}
	return false
}

// lookAgain reads the session now, for at most holdRead even when something in the
// read does not listen to its context.
func (s *server) lookAgain(ctx context.Context, n notification) attentionInfo {
	ctx, cancel := context.WithTimeout(withOperatorLane(ctx), holdRead)
	defer cancel()
	done := make(chan attentionInfo, 1)
	go func() {
		se, err := s.findSession(ctx, n.SessionID)
		if err != nil {
			done <- attentionInfo{Unavailable: true}
			return
		}
		done <- s.probeAttention(ctx, se)
	}()
	select {
	case info := <-done:
		return info
	case <-ctx.Done():
		return attentionInfo{Unavailable: true}
	}
}

func (s *server) publishCards(t *holdTimer) {
	for _, id := range t.cards {
		s.publishCard(id)
	}
}

// publishCard tells open apps about a card that changed.
func (s *server) publishCard(id string) {
	if n, ok := s.push.notif(id); ok && s.hub != nil {
		s.hub.publish(map[string]any{"type": "notification", "notification": s.cardWire(n)})
	}
}

// --- the claim ---

// capClaim lets a token mark a held prompt as tower's, and nothing else: auth
// refuses it everywhere, so it can neither read nor answer.
const capClaim = "claim"

var grantName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)

// authClaim: a header bearer with the claim right, from this machine itself.
func (s *server) authClaim(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		dt, ok := s.tokens.find(bearerHeaderOnly(r))
		reason := localClient(r)
		if !ok || !dt.hasCap(capClaim) {
			reason = "a device token with the claim right is required"
		}
		if reason != "" {
			s.towerLog(map[string]any{"action": r.URL.Path, "allowed": false, "device": dt.Name, "login": tsLogin(r), "reason": reason})
			httpError(w, http.StatusForbidden, reason)
			return
		}
		next.ServeHTTP(w, r)
	})
}

// POST /api/rc/attention/claim {session, grant}: tower has the prompt that is held for
// this session. It presses no key; tower answers from its own session.
func (s *server) handleClaim(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Session string `json:"session"` // id or title
		Grant   string `json:"grant"`
	}
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&req) != nil || strings.TrimSpace(req.Session) == "" {
		httpError(w, http.StatusBadRequest, "session and grant required")
		return
	}
	if !grantName.MatchString(req.Grant) {
		httpError(w, http.StatusBadRequest, "grant must be a plain name")
		return
	}
	ctx, cancel := cliCtx(r.Context(), 5*time.Second)
	defer cancel()
	se, err := s.findSession(ctx, strings.TrimSpace(req.Session))
	if err != nil {
		httpError(w, http.StatusNotFound, err.Error())
		return
	}
	row, _ := s.attn.get(se.ID)
	n, why := s.push.claimHold(se.ID, row.PromptID, req.Grant)
	if why != "" {
		httpError(w, http.StatusConflict, why)
		return
	}
	log.Printf("hold: claimed notification=%s session=%s claim=%q", n.ID, se.ID, req.Grant)
	s.publishCard(n.ID)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "until": n.Hold.Until, "text": fmt.Sprintf("the phone hears of it at %s", time.UnixMilli(n.Hold.Until).UTC().Format("15:04:05Z"))})
}
