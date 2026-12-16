package main

import (
	"context"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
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
	runs      map[string]promptRun // keyed by attention ID and, when there is one, run key
	lastMiss  uint64
	baselined bool
}

type promptRun struct {
	id       string // stable across redraws of the same prompt
	exact    string // the transcript's own question ID, once known
	notified bool
}

const obsBits = 20

func newAttentionCache() *attentionCache {
	return &attentionCache{m: make(map[string]attentionInfo), sessions: make(map[string]*attentionSession)}
}

// Reserve whole blocks before using them. Even a crash or a clock step back
// cannot make a new observation compare older than one already on a phone.
func (s *server) initAttention(dir string, now time.Time) error {
	c := s.attn
	c.path = filepath.Join(dir, "deck-remote-attention-block")
	var saved int64
	if b, err := os.ReadFile(c.path); err == nil {
		saved, err = strconv.ParseInt(strings.TrimSpace(string(b)), 10, 64)
		if err != nil || !validBlock(saved+1) {
			// The cards below still know the counter; a fresh file is written.
			log.Printf("attention: resetting unreadable %s", c.path)
			saved = 0
		}
	} else if !os.IsNotExist(err) {
		return err
	}
	for _, n := range s.push.notifs {
		if b := max(n.Obs, n.ResolvedObs) >> obsBits; validBlock(b + 1) {
			saved = max(saved, b)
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
		a := c.session(n.SessionID)
		if a.runs == nil {
			a.runs = make(map[string]promptRun)
		}
		seed := attentionInfo{ID: n.AttentionID, runKey: n.RunKey}
		a.putRun(seed, promptRun{id: n.PromptID, exact: seed.exactID(), notified: true})
		a.baselined = true
		c.m[n.SessionID] = attentionInfo{
			Pending: true, Unavailable: true, Kind: n.Kind, ID: n.AttentionID,
			PromptID: n.PromptID, Obs: n.Obs, unanchored: n.Unanchored, runKey: n.RunKey,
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

func (a *attentionSession) updateRuns(prev attentionInfo, info *attentionInfo) {
	if !info.Pending {
		a.runs = nil
		return
	}
	old := a.runs
	a.runs = make(map[string]promptRun, 2+len(info.alsoPending))
	for _, id := range info.alsoPending {
		run, ok := old[id]
		if !ok {
			run.id = id + "@" + strconv.FormatInt(info.Obs, 10)
		}
		a.runs[id] = run
	}
	run, ok := old[info.ID]
	if !ok && info.runKey != "" {
		run, ok = old[info.runKey]
		if exact := info.exactID(); ok && exact != "" && run.exact != "" && run.exact != exact {
			run, ok = promptRun{}, false // the transcript says it is another question
		}
	}
	if !ok && prev.Kind == "approval" && info.Kind == "approval" && (prev.unanchored || info.unanchored) {
		run, ok = old[prev.ID]
	}
	if !ok {
		run.id = info.ID + "@" + strconv.FormatInt(info.Obs, 10)
	}
	if exact := info.exactID(); exact != "" {
		run.exact = exact
	}
	a.putRun(*info, run)
	info.PromptID = run.id
}

func (a *attentionSession) putRun(info attentionInfo, run promptRun) {
	a.runs[info.ID] = run
	if info.runKey != "" {
		a.runs[info.runKey] = run
	}
}

// exactID is set when the ID names one question for certain, unlike a
// fingerprint of what the pane shows.
func (i attentionInfo) exactID() string {
	if strings.HasPrefix(i.ID, "claude-askq-") {
		return i.ID
	}
	return ""
}

var promptFirstOption = regexp.MustCompile(`(?m)^[ \t│]*[❯›>•*]?[ \t]*1[.)][ \t]`)

// promptRunKey identifies a dialog by what it asks, in the text above its
// options. The cursor, a typed amendment, the footer, line wraps and frames
// change while it waits. Two dialogs that share a key without an idle read in
// between share a card, so a live prompt is never resolved by mistake.
func promptRunKey(dialog string) string {
	if at := promptFirstOption.FindAllStringIndex(dialog, -1); len(at) > 0 {
		dialog = dialog[:at[len(at)-1][0]]
	}
	return foldRunKey(dialog)
}

func foldRunKey(text string) string {
	return "run-" + strconv.FormatUint(hashStr(strings.Map(func(r rune) rune {
		if unicode.IsSpace(r) || strings.ContainsRune("│─╭╮╰╯", r) {
			return -1
		}
		return r
	}, text)), 16)
}

// The first notifying sweep baselines pre-existing prompts. A probe seeing
// the next run first must not consume its one notification.
func (a *attentionSession) takeUnnotified(info attentionInfo) bool {
	first := !a.baselined
	a.baselined = true
	if !info.Pending {
		return false
	}
	run := a.runs[info.ID]
	if run.notified {
		return false
	}
	run.notified = true
	a.putRun(info, run)
	return !first
}

// Caller holds the session gate. Unknown changes only the availability flag:
// it never advances obs, ends a run, or emits a false negative to older PWAs.
func (s *server) commitAttention(id string, a *attentionSession, info attentionInfo) attentionInfo {
	c := s.attn
	c.mu.Lock()
	prev := c.m[id]
	next := c.obs + 1
	if !info.Unavailable && next>>obsBits != c.obs>>obsBits {
		if err := c.reserve(next >> obsBits); err != nil {
			log.Printf("attention: %v", err)
			info.Unavailable = true
		}
	}
	if info.Unavailable || (info.Pending && info.ID == "") {
		prev.Unavailable = true
		c.m[id] = prev
		c.mu.Unlock()
		return attentionInfo{Unavailable: true}
	}
	c.obs = next
	info.Obs = next
	a.updateRuns(prev, &info)
	c.m[id] = info
	c.mu.Unlock()
	var resolved []string
	if s.push != nil {
		resolved = s.push.resolve(id, info.Obs, a.runs)
	}
	if s.hub != nil && (len(resolved) > 0 || prev.Pending != info.Pending || prev.ID != info.ID || !slices.Equal(prev.Actions, info.Actions)) {
		s.hub.publish(map[string]any{
			"type": "attention", "sessionId": id, "pending": info.Pending, "kind": info.Kind,
			"attentionId": info.ID, "n": len(info.Questions), "readOnly": info.ReadOnly, "ts": time.Now().Unix(),
			"obs": info.Obs, "promptId": info.PromptID, "resolved": resolved,
		})
	}
	return info
}

func (s *server) probeAttention(ctx context.Context, se sessionInfo) attentionInfo {
	a := s.attn.session(se.ID)
	if !a.lock(ctx) {
		return attentionInfo{Unavailable: true}
	}
	defer a.unlock()
	pane, paneErr := s.paneFor(ctx, se)
	info, err := s.adapterFor(se).Attention(ctx, se, pane, paneErr == nil)
	if err != nil || ctx.Err() != nil {
		info = attentionInfo{Unavailable: true}
	}
	if !info.Unavailable {
		a.lastMiss = 0
	}
	return s.commitAttention(se.ID, a, info)
}
