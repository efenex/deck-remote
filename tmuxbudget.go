package main

import (
	"context"
	"errors"
	"fmt"
	"os/exec"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// tmux exec budget (task deckremote-poll-budget, 2026-10-21).
//
// The 6 s watcher sweep captured the pane of EVERY listed session, dead ones
// included: ~94-170 `tmux capture-pane -S -2000` execs per sweep (~25/s, 15-17k
// per 10 min) of which most just answered "can't find session". Three changes:
//
//  1. One `tmux list-panes -a -F #{session_name}` per socket per sweep gives the
//     set of live sessions. A session absent from it is gone: no capture, no
//     show-environment (tmuxLive).
//  2. Every tmux exec (capture-pane, list-panes, show-environment) passes one
//     pacing gate: at most one exec per tmuxInterval (500 ms = 2/s sustained,
//     no burst). A caller whose slot would fall past its deadline is refused
//     (errTmuxThrottled) without running anything; the sweep skips that session
//     for this tick and serves the longest-unrefreshed ones first next tick.
//  3. Exponential backoff after a tmux fault (server down, socket error, exec
//     failure): 1 s, 2 s, 4 s … 30 s, reset by the first success. A definitive
//     per-session answer (can't find session, unknown variable) is not a fault.

const (
	tmuxInterval   = 500 * time.Millisecond
	tmuxBackoffMin = time.Second
	tmuxBackoffMax = 30 * time.Second
	// tmuxLiveFresh: how long a list-panes answer may serve captures that are not
	// part of a sweep (a phone request between two sweeps).
	tmuxLiveFresh = 15 * time.Second
	// tmuxMaxWait caps a wait for a slot when the caller's context has no deadline.
	tmuxMaxWait = 30 * time.Second
	// tmuxOperatorInterval paces the operator lane (below): a phone request, not a sweep.
	tmuxOperatorInterval = 40 * time.Millisecond
)

// The operator lane (task deckremote-card-live, 2026-10-21). An answer walk is a few dozen
// pane captures and the operator is watching it; behind the sweep's 2/s gate each capture queued
// behind whatever the 4 sweep workers had already reserved, so a 4-question menu took 15-17 s.
// A context marked withOperatorLane paces on its own gate (one exec per tmuxOperatorInterval,
// never delayed by sweep reservations; a tmux fault backoff still holds it) and does not move the sweep's slot.
// Only requests an authenticated phone initiates (answering, loading a card) take it; the sweep
// and every background caller stay on the shared 2/s budget.
type tmuxLaneKey struct{}

func withOperatorLane(ctx context.Context) context.Context {
	return context.WithValue(ctx, tmuxLaneKey{}, true)
}

func operatorLane(ctx context.Context) bool {
	v, _ := ctx.Value(tmuxLaneKey{}).(bool)
	return v
}

// errTmuxThrottled: the budget (pacing or backoff) refused the exec. Nothing was
// run, and the session's state is unknown, not gone: callers must not fall back
// to a different exec path.
var errTmuxThrottled = errors.New("tmux exec budget exhausted")

type tmuxLiveSet struct {
	at    time.Time
	names map[string]bool
}

type tmuxBudget struct {
	mu       sync.Mutex
	interval time.Duration // 0 = unpaced (tests)
	next     time.Time     // earliest start of the next exec
	backoff  time.Duration
	until    time.Time // no exec before this (backoff)
	live     map[string]tmuxLiveSet
	paneAt   map[string]time.Time // last pane refresh per session, for sweep ordering
	opNext   time.Time            // operator lane: earliest start of its next exec

	throttled atomic.Int64
	faults    atomic.Int64
	opExec    atomic.Int64
}

func newTmuxBudget() *tmuxBudget {
	return &tmuxBudget{interval: tmuxInterval, live: map[string]tmuxLiveSet{}, paneAt: map[string]time.Time{}}
}

// acquire reserves the next exec slot and sleeps until it. It refuses (without
// consuming a slot) when the slot would start after ctx's deadline.
func (b *tmuxBudget) acquire(ctx context.Context) error {
	b.mu.Lock()
	now := time.Now()
	slot := now
	if b.next.After(slot) {
		slot = b.next
	}
	if b.until.After(slot) {
		slot = b.until
	}
	limit := now.Add(tmuxMaxWait)
	if dl, ok := ctx.Deadline(); ok && dl.Before(limit) {
		limit = dl
	}
	if slot.After(limit) {
		b.mu.Unlock()
		b.throttled.Add(1)
		return errTmuxThrottled
	}
	b.next = slot.Add(b.interval)
	b.mu.Unlock()
	if d := time.Until(slot); d > 0 {
		t := time.NewTimer(d)
		defer t.Stop()
		select {
		case <-t.C:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	return nil
}

// acquireOperator reserves the next operator-lane slot. It ignores the sweep's pacing (other
// callers' reservations) but still waits out a tmux fault backoff, and honours ctx.
func (b *tmuxBudget) acquireOperator(ctx context.Context) error {
	b.mu.Lock()
	now := time.Now()
	slot := now
	if b.opNext.After(slot) {
		slot = b.opNext
	}
	if b.until.After(slot) { // a sick tmux is not hammered by the operator lane either
		slot = b.until
	}
	if dl, ok := ctx.Deadline(); ok && slot.After(dl) {
		b.mu.Unlock()
		b.throttled.Add(1)
		return errTmuxThrottled
	}
	b.opNext = slot.Add(tmuxOperatorInterval)
	b.mu.Unlock()
	b.opExec.Add(1)
	if d := time.Until(slot); d > 0 {
		t := time.NewTimer(d)
		defer t.Stop()
		select {
		case <-t.C:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	return nil
}

// fault records a tmux-level failure and doubles the backoff; ok resets it.
func (b *tmuxBudget) fault() {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.backoff == 0 {
		b.backoff = tmuxBackoffMin
	} else if b.backoff *= 2; b.backoff > tmuxBackoffMax {
		b.backoff = tmuxBackoffMax
	}
	b.until = time.Now().Add(b.backoff)
	b.faults.Add(1)
}

func (b *tmuxBudget) ok() {
	b.mu.Lock()
	b.backoff, b.until = 0, time.Time{}
	b.mu.Unlock()
}

func (b *tmuxBudget) setLive(socket string, names map[string]bool) {
	b.mu.Lock()
	b.live[socket] = tmuxLiveSet{at: time.Now(), names: names}
	b.mu.Unlock()
}

// gone reports that a fresh list-panes answer for the socket does not list the
// session. An unknown or stale answer is "not known to be gone".
func (b *tmuxBudget) gone(socket, name string) bool {
	if name == "" {
		return false
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	ls, ok := b.live[socket]
	return ok && time.Since(ls.at) < tmuxLiveFresh && !ls.names[name]
}

func (b *tmuxBudget) touched(id string) {
	b.mu.Lock()
	b.paneAt[id] = time.Now()
	b.mu.Unlock()
}

// tmuxFault: an error that says tmux itself is unhealthy, as opposed to a
// definitive answer about one session.
func tmuxFault(err error) bool {
	if err == nil {
		return false
	}
	var ee *exec.ExitError
	if !errors.As(err, &ee) {
		return true // could not start, killed by timeout…
	}
	m := strings.ToLower(err.Error())
	return strings.Contains(m, "no server running") || strings.Contains(m, "error connecting to") ||
		strings.Contains(m, "server exited") || strings.Contains(m, "lost server")
}

// tmuxExec runs one tmux command through the budget. socket "" = tmux's default.
func (s *server) tmuxExec(ctx context.Context, socket string, args ...string) ([]byte, error) {
	acquire := s.tmux.acquire
	if operatorLane(ctx) {
		acquire = s.tmux.acquireOperator
	}
	if err := acquire(ctx); err != nil {
		return nil, err
	}
	bin := s.cfg.tmuxBin
	if bin == "" {
		bin = "tmux"
	}
	if socket != "" {
		args = append([]string{"-L", socket}, args...)
	}
	s.execTmux.Add(1)
	out, err := exec.CommandContext(ctx, bin, args...).Output()
	if err != nil {
		stderr := ""
		var ee *exec.ExitError
		if errors.As(err, &ee) {
			stderr = strings.TrimSpace(string(ee.Stderr))
		}
		err = fmt.Errorf("tmux %s: %w: %s", args[0], err, stderr)
		if tmuxFault(err) && ctx.Err() == nil {
			s.tmux.fault()
		} else if ctx.Err() == nil {
			s.tmux.ok() // tmux answered
		}
		return out, err
	}
	s.tmux.ok()
	return out, nil
}

func cutLast(s string) (before, after string, ok bool) {
	i := strings.LastIndexByte(s, ':')
	if i < 0 {
		return s, "", false
	}
	return s[:i], s[i+1:], true
}

type tmuxInventory struct {
	sessions map[string]bool
	panes    map[string]bool // nil if any line lacked a valid identity
}

// refreshLive runs one list-panes per distinct socket among the sessions and
// stores the live-session sets. A refused or failed list leaves the previous
// answer in place (it simply ages out); "no server" means nothing is alive there.
// The return value contains only successful answers from THIS sweep, not
// cached answers or connection failures used for subprocess backoff.
func (s *server) refreshLive(ctx context.Context, sessions []sessionInfo) map[string]tmuxInventory {
	live := map[string]tmuxInventory{}
	seen := map[string]bool{}
	for _, se := range sessions {
		if se.TmuxSession == "" || seen[se.TmuxSocket] {
			continue
		}
		seen[se.TmuxSocket] = true
		out, err := s.tmuxExec(ctx, se.TmuxSocket, "list-panes", "-a", "-F", "#{session_name}:#{start_time}:#{pane_id}")
		if err != nil {
			if tmuxSessionGone(err) { // no server on the socket
				s.tmux.setLive(se.TmuxSocket, map[string]bool{})
			}
			continue
		}
		names, panes := map[string]bool{}, map[string]bool{}
		for _, line := range strings.Split(strings.TrimSuffix(string(out), "\n"), "\n") {
			// tmux replaces a tab by "_" for a client without a UTF-8 locale.
			// Cut from the right: a session name may itself contain a colon.
			rest, pane, _ := cutLast(line)
			name, start, ok := cutLast(rest)
			if !ok {
				name = line
			}
			if name != "" {
				names[name] = true
			}
			if !ok || name == "" {
				panes = nil
				continue
			}
			if key := paneKey(se.TmuxSocket, start, pane); key == "" {
				panes = nil
			} else if panes != nil {
				panes[key] = true
			}
		}
		s.tmux.setLive(se.TmuxSocket, names)
		live[se.TmuxSocket] = tmuxInventory{sessions: names, panes: panes}
	}
	return live
}

// order sorts sessions in place for a sweep: working or waiting ones first (the
// phone cares most about them), then by how long ago their pane was refreshed.
func (b *tmuxBudget) order(sessions []sessionInfo) {
	b.mu.Lock()
	defer b.mu.Unlock()
	hot := func(se sessionInfo) int {
		if se.Status == "running" || se.Status == "waiting" {
			return 0
		}
		return 1
	}
	sort.SliceStable(sessions, func(i, j int) bool {
		if hi, hj := hot(sessions[i]), hot(sessions[j]); hi != hj {
			return hi < hj
		}
		return b.paneAt[sessions[i].ID].Before(b.paneAt[sessions[j].ID])
	})
}
