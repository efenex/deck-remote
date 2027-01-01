package main

import (
	"context"
	"fmt"
	"log"
	"maps"
	"os"
	"path/filepath"

	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

// A reader owns the session from before capture through recording any card.
// List builders just copy m: they never wait for a capture or infer attention
// from a separately sampled activity snapshot.
type attentionCache struct {
	mu       sync.RWMutex
	m        map[string]attentionInfo
	sessions map[string]*attentionSession
	obs      int64
	path     string
	sweep    uint64
}

type attentionSession struct {
	gate      chan struct{}
	open      []*occurrence // oldest first; carded prompts plus the current candidate
	lastMiss  uint64
	baselined bool
}

type occurrence struct {
	paneMiss               uint64
	id, pane, transcriptID string
	frames                 []string
	carded, unanchored     bool
	lastSweep              uint64
	first                  time.Time // first sighting
	phone                  bool      // key sent successfully, no positive receipt yet
	// When that key went out, zeroed as soon as any read still finds the prompt:
	// a close after that is no longer provably the phone's.
	phoneAt time.Time
}

// Who closed a card, as far as this server can prove it. Tower, the terminal,
// Remote Control and Claude's own timeout all look the same from here, so they
// stay "": no longer open.
const (
	closedByPhone = "phone" // answered through this server
	closedByGone  = "gone"  // its session or pane ended
)

// phoneProof bounds how long after our key a close still counts as ours.
const phoneProof = 30 * time.Second

const obsBits = 20

func newAttentionCache() *attentionCache {
	return &attentionCache{m: make(map[string]attentionInfo), sessions: make(map[string]*attentionSession)}
}

// Reserve whole blocks before using them. Even a crash or a clock step back
// cannot make a new observation compare older than one already on a phone.
func (s *server) initAttention(dir string, now time.Time) error {
	c := s.attn
	c.path = filepath.Join(dir, "deck-remote-attention-block")
	ceiling := now.Unix() + (1 << 30)
	var saved int64
	if b, err := os.ReadFile(c.path); err == nil {
		saved, err = strconv.ParseInt(strings.TrimSpace(string(b)), 10, 64)
		if err != nil || saved < 0 || saved > ceiling || !validBlock(saved+1) {
			// The cards below still know the counter; a fresh file is written.
			log.Printf("attention: resetting unreadable %s", c.path)
			saved = 0
		}
	} else if !os.IsNotExist(err) {
		return err
	}
	for _, n := range s.push.notifs {
		for _, v := range []int64{n.Obs, n.ResolvedObs} {
			if b := v >> obsBits; b <= ceiling && validBlock(b+1) {
				saved = max(saved, b)
			}
		}
	}
	block := max(saved+1, now.Unix())
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	if err := c.reserve(block); err != nil {
		return err
	}
	c.obs = block << obsBits
	// At boot the push manager and ledger have no other users. Seed oldest
	// first so the most recent card supplies the initial (unknown) Deck row.
	for _, n := range s.push.notifs {
		if n.PromptID == "" || n.AttentionID == "" || n.ResolvedObs != 0 {
			continue
		}
		// A corrupt future Obs must not veto every subsequent sweep or
		// cause the Deck to reject all newer observations as stale.
		if n.Obs < 0 || n.Obs > c.obs {
			n.Obs = 0
		}
		a := c.session(n.SessionID)
		a.open = append(a.open, &occurrence{id: n.PromptID, pane: n.Pane, transcriptID: n.TranscriptID, frames: []string{n.Frame}, carded: true, unanchored: n.Unanchored})
		a.baselined = true
		c.m[n.SessionID] = attentionInfo{
			Pending: true, Unavailable: true, Kind: n.Kind, ID: n.AttentionID,
			PromptID: n.PromptID, Obs: n.Obs, unanchored: n.Unanchored, pane: n.Pane, frame: n.Frame, transcriptID: n.TranscriptID,
		}
	}
	return nil
}

func validBlock(block int64) bool { return block >= 0 && block < 1<<(53-obsBits) }

func (c *attentionCache) reserve(block int64) error {
	if !validBlock(block) {
		return fmt.Errorf("attention counter outside safe integer range")
	}
	if c.path == "" { // in-memory server
		return nil
	}
	tmp := c.path + ".tmp"
	if err := os.WriteFile(tmp, []byte(strconv.FormatInt(block, 10)), 0600); err != nil {
		return err
	}
	return os.Rename(tmp, c.path)
}

func (c *attentionCache) beginSweep() (uint64, int64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.sweep++
	return c.sweep, c.obs
}

func (c *attentionCache) session(id string) *attentionSession {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.sessions[id] == nil {
		c.sessions[id] = &attentionSession{gate: make(chan struct{}, 1)}
	}
	return c.sessions[id]
}

func (a *attentionSession) lock(ctx context.Context) bool {
	select {
	case a.gate <- struct{}{}:
		return true
	case <-ctx.Done():
		return false
	}
}

func (a *attentionSession) tryLock() bool {
	select {
	case a.gate <- struct{}{}:
		return true
	default:
		return false
	}
}

func (a *attentionSession) unlock() { <-a.gate }

func (c *attentionCache) get(id string) (attentionInfo, bool) {
	c.mu.RLock()
	defer c.mu.RUnlock()
	info, ok := c.m[id]
	return info, ok
}

// Only a successful list-panes on two consecutive sweeps counts. A skipped
// sweep, a socket fault, a cached absence or a newer live probe breaks the pair.
func (a *attentionSession) deadSession(se sessionInfo, tick uint64, live map[string]bool) bool {
	if (se.Status != "stopped" && se.Status != "error") || se.TmuxSession == "" || live == nil || live[se.TmuxSession] {
		a.lastMiss = 0
		return false
	}
	dead := a.lastMiss != 0 && a.lastMiss+1 == tick
	a.lastMiss = tick
	return dead
}

// Prefer a transcript identity over every frame alias. When the transcript
// is missing, the newest matching occurrence in this pane wins.
func (a *attentionSession) match(info attentionInfo) *occurrence {
	var byFrame, unanchored *occurrence
	for _, o := range a.open {
		if o.pane != info.pane {
			continue
		}
		if info.transcriptID != "" {
			if o.transcriptID == info.transcriptID {
				return o
			}
			if o.transcriptID != "" {
				continue
			}
		}
		if slices.Contains(o.frames, info.frame) {
			byFrame = o
		}
		if info.unanchored && o.unanchored && info.transcriptID == "" {
			unanchored = o
		}
	}
	if byFrame != nil {
		return byFrame
	}
	return unanchored
}

func (a *attentionSession) identify(s *server, id string, info *attentionInfo) *occurrence {
	if info.frame == "" {
		info.frame = info.ID
	}
	o := a.match(*info)
	if o == nil {
		o = &occurrence{id: info.ID + "@" + strconv.FormatInt(info.Obs, 10), pane: info.pane, unanchored: info.unanchored, first: time.Now()}
		a.open = append(a.open, o)
	}
	if info.transcriptID != "" && o.transcriptID == "" {
		o.transcriptID = info.transcriptID
		if o.carded {
			s.push.learnTranscript(id, o.id, o.transcriptID)
		}
	}
	if len(o.frames) == 0 || info.transcriptID != "" && !slices.Contains(o.frames, info.frame) {
		o.frames = append(o.frames, info.frame)
	}
	info.PromptID = o.id
	o.phoneAt = time.Time{}
	return o
}

// An unseen frame under an open card might be a rewrap or amendment.
// Let it settle over two consecutive sweeps (never probes), then give it
// its own card once. Do not lose a different command by folding whitespace.
func (a *attentionSession) shouldRecord(current *occurrence, tick uint64, unread bool) bool {
	settled := current.lastSweep != 0 && current.lastSweep+1 == tick
	current.lastSweep = tick
	if current.carded {
		return false
	}
	if unread { // a menu on its way to the screen is not a new form of it
		return settled
	}
	if current.transcriptID != "" {
		return true
	}
	for _, o := range a.open {
		if o.carded && !o.phone && o.pane == current.pane {
			return settled
		}
	}
	return true
}

// Inputs and deferred delivery for one serialized capture. No network I/O
// takes place under the session gate.
type attentionRead struct {
	tick         uint64 // zero for operator probes
	notify, dead bool
	receipt      string
	payload      pushPayload
	card         notification
	silent       bool
}

// Count only successful consecutive inventories of this socket while the
// session is alive. A fresh capture can veto an earlier shared inventory.
func (a *attentionSession) missingPanes(se sessionInfo, tick uint64, live tmuxInventory, captured string) []string {
	if !live.sessions[se.TmuxSession] || live.panes == nil {
		return nil
	}
	var gone []string
	for _, o := range a.open {
		if !strings.HasPrefix(o.pane, "tmux:"+se.TmuxSocket+":") || live.panes[o.pane] || o.pane == captured {
			o.paneMiss = 0
			continue
		}
		if o.paneMiss != 0 && o.paneMiss+1 == tick {
			gone = append(gone, o.id)
		}
		o.paneMiss = tick
	}
	return gone
}

func (a *attentionSession) proofs(info attentionInfo, read *attentionRead) map[string]bool {
	proven := make(map[string]bool)
	for _, id := range info.gone {
		proven[id] = true
	}
	idle := !info.Unavailable && !info.Pending && info.pane != ""
	if read.dead || idle && info.sole {
		proven[""] = true
	}
	for _, o := range a.open {
		paneIdle := idle && (o.pane == info.pane || o.pane == "" && info.sole)
		answered := o.transcriptID != "" && slices.Contains(info.answered, o.transcriptID)
		absent := o.transcriptID != "" && info.pane == o.pane && info.listed != nil && !slices.Contains(info.listed, o.transcriptID)
		if read.dead || o.id == read.receipt || paneIdle || answered || absent {
			proven[o.id] = true
		}
	}
	return proven
}

// closers names who closed the proven cards. Ask before the ledger drops them.
func (a *attentionSession) closers(info attentionInfo, read *attentionRead, proven map[string]bool, now time.Time) map[string]string {
	by := make(map[string]string)
	for id := range proven {
		if read.dead || slices.Contains(info.gone, id) {
			by[id] = closedByGone
		}
	}
	for _, o := range a.open {
		if !proven[o.id] {
			continue
		}
		if o.id == read.receipt || by[o.id] == "" && !o.phoneAt.IsZero() && now.Sub(o.phoneAt) < phoneProof {
			by[o.id] = closedByPhone
		}
	}
	return by
}

func (c *attentionCache) nextObservation() (int64, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	next := c.obs + 1
	if next>>obsBits != c.obs>>obsBits {
		if err := c.reserve(next >> obsBits); err != nil {
			return 0, err
		}
	}
	c.obs = next
	return next, nil
}

// cardOpenFor is how long one sighting of a prompt keeps its card "open": a few
// sweeps, so a throttled or half-drawn read does not flicker it.
const cardOpenFor = 30 * time.Second

// cardState is what the Inbox may claim about a prompt card right now. Only a
// recent sighting of this very prompt is "open"; an unresolved card without one
// (session unreadable or no longer listed, another prompt on top, a card with no
// prompt identity) is "unconfirmed".
func (s *server) cardState(n notification, now time.Time) string {
	if n.Kind != "approval" && n.Kind != "question" {
		return ""
	}
	if n.ResolvedObs != 0 {
		return "closed"
	}
	if s.attn != nil {
		row, _ := s.attn.get(n.SessionID)
		if row.Pending && n.shows(row) && now.Sub(row.seenAt) < cardOpenFor {
			return "open"
		}
	}
	return "unconfirmed"
}

func (s *server) commitAttention(id string, a *attentionSession, info attentionInfo) attentionInfo {
	return s.applyAttention(sessionInfo{ID: id}, a, info, &attentionRead{})
}

// The caller owns the session gate from before capture through this commit.
// A parser miss affects availability only. Independent proofs can still
// arrive on that read, e.g. a tool_result while the terminal is redrawing.
func (s *server) applyAttention(se sessionInfo, a *attentionSession, info attentionInfo, read *attentionRead) attentionInfo {
	c := s.attn
	prev, _ := c.get(se.ID)
	if read.tick != 0 {
		read.silent = !a.baselined
		a.baselined = true
	}
	if info.Pending && info.ID == "" {
		info = attentionInfo{Unavailable: true}
	}
	// Half a redraw of a menu that has a card reads as an unknown one: then nothing is known.
	if info.unread && slices.ContainsFunc(a.open, func(o *occurrence) bool {
		return o.carded && o.pane == info.pane && !slices.Contains(o.frames, info.frame)
	}) {
		info = attentionInfo{Unavailable: true, pane: info.pane, answered: info.answered, listed: info.listed, gone: info.gone}
	}
	proven := a.proofs(info, read)
	if !info.Unavailable || len(proven) > 0 {
		obs, err := c.nextObservation()
		if err != nil {
			log.Printf("attention: %v", err)
			info = attentionInfo{Unavailable: true}
			proven = nil
		} else {
			info.Obs = obs
		}
	}
	by := a.closers(info, read, proven, time.Now())
	a.open = slices.DeleteFunc(a.open, func(o *occurrence) bool { return proven[o.id] })
	var current *occurrence
	if info.Pending && !info.Unavailable {
		current = a.identify(s, se.ID, &info)
		info.seenAt = time.Now()
		if read.tick != 0 && a.shouldRecord(current, read.tick, info.unread) && read.notify && s.push != nil {
			carding := info
			carding.firstSeen = current.first
			if read.silent {
				carding.hold = "" // no push follows this card, so there is none to hold
			}
			read.payload, read.card = s.recordAttention(se, carding)
			current.carded = read.card.ID != ""
		}
		if current.carded && s.push != nil {
			s.push.seenHold(current.id, info.hold == "") // "": a countdown began, or part of it is out of sight
		}
		// A key is not a receipt. Re-observing its frame on a sweep cancels
		// the mark. A replacement must have its own card before we close anything.
		if read.tick != 0 {
			for _, o := range a.open {
				if !o.phone || o.pane != current.pane {
					continue
				}
				if o == current || slices.Contains(o.frames, info.frame) {
					o.phone, o.phoneAt = false, time.Time{}
					continue
				}
				if current.carded && !info.unanchored {
					proven[o.id] = true
					maps.Copy(by, a.closers(info, read, map[string]bool{o.id: true}, time.Now()))
				}
			}
		}
	}
	if !info.Unavailable {
		// Do not retain an unbounded history of uncaptured redraws or muted frames.
		a.open = slices.DeleteFunc(a.open, func(o *occurrence) bool { return proven[o.id] || !o.carded && o != current })
	}
	row := info
	if info.Unavailable {
		row = prev
		row.Unavailable = true
		if prev.Pending && prev.PromptID != "" && proven[prev.PromptID] {
			row = attentionInfo{Unavailable: true, Obs: info.Obs}
		}
	}
	c.mu.Lock()
	c.m[se.ID] = row
	c.mu.Unlock()
	var resolved []string
	closed := map[string]string{} // notification ID -> who; a parallel field, older apps read only "resolved"
	if len(proven) > 0 && s.push != nil {
		resolved = s.push.resolve(se.ID, info.Obs, proven, by)
		for _, id := range resolved {
			if n, ok := s.push.notif(id); ok && n.ResolvedBy != "" {
				closed[id] = n.ResolvedBy
			}
		}
	}
	if s.hub != nil && (len(resolved) > 0 || prev.Pending != row.Pending || prev.PromptID != row.PromptID || read.tick != 0 && prev.ID != row.ID || !slices.Equal(prev.Actions, row.Actions)) {
		s.hub.publish(map[string]any{
			"type": "attention", "sessionId": se.ID, "pending": row.Pending, "kind": row.Kind,
			"attentionId": row.ID, "n": len(row.Questions), "readOnly": row.ReadOnly, "ts": time.Now().Unix(),
			"obs": info.Obs, "promptId": row.PromptID, "resolved": resolved, "resolvedBy": closed,
		})
	}
	return info
}

func (s *server) probeAttention(ctx context.Context, se sessionInfo) attentionInfo {
	return s.afterResponse(ctx, se, attentionInfo{}, attentionResponseResult{})
}

// Snapshot the occurrence BEFORE dispatch. Never infer the target from a new
// prompt that happened to arrive while the phone's request was in flight.
func (s *server) responseTarget(id, attentionID string) attentionInfo {
	target, _ := s.attn.get(id)
	if target.Pending && target.ID == attentionID {
		return target
	}
	return attentionInfo{}
}

func (s *server) afterResponse(ctx context.Context, se sessionInfo, target attentionInfo, result attentionResponseResult) attentionInfo {
	a := s.attn.session(se.ID)
	if !a.lock(ctx) {
		return attentionInfo{Unavailable: true}
	}
	defer a.unlock()
	read := attentionRead{}
	if result.Responded && target.PromptID != "" {
		// A sweep can close the card between our key and this line.
		id := ""
		if result.Cleared || result.verified {
			id = s.push.claimClosed(se.ID, target, closedByPhone)
		}
		if id != "" && s.hub != nil {
			row, _ := s.attn.get(se.ID)
			s.hub.publish(map[string]any{
				"type": "attention", "sessionId": se.ID, "pending": row.Pending, "kind": row.Kind,
				"attentionId": row.ID, "n": len(row.Questions), "readOnly": row.ReadOnly, "ts": time.Now().Unix(),
				"obs": row.Obs, "promptId": row.PromptID, "resolved": []string{id}, "resolvedBy": map[string]string{id: closedByPhone},
			})
		}
		for _, o := range a.open {
			if o.id == target.PromptID && o.pane == target.pane {
				if result.verified {
					read.receipt = o.id
				} else {
					o.phone = true
					if !o.unanchored || slices.Contains(o.frames, target.frame) {
						o.phoneAt = time.Now()
					}
				}
				break
			}
		}
	}
	capture, paneErr := s.captureFor(ctx, se)
	info, err := s.adapterFor(se).Attention(ctx, se, capture.text, paneErr == nil)
	if err != nil || ctx.Err() != nil {
		info = attentionInfo{Unavailable: true}
	}
	info = capture.bind(info)
	for _, o := range a.open {
		if o.pane == capture.key {
			o.paneMiss = 0
		}
	}
	if !info.Unavailable {
		a.lastMiss = 0
	}
	info = s.applyAttention(se, a, info, &read)
	if !result.Cleared && info.Unavailable {
		// Nobody saw our key work, and this read cannot tell either.
		for _, o := range a.open {
			o.phoneAt = time.Time{}
		}
	}
	return info
}
