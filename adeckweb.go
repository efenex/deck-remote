package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"
)

// Session-list source. The old code shelled `agent-deck list --json` for EVERY
// list/findSession — the watcher every 6s plus each PWA probe — and each spawn
// is a full Go-binary startup + registry load. That process churn (invisible to
// top; powermetrics DEAD_TASKS ~2 cores on this machine) is the CLI polling
// burn this file removes: the agent-deck web server we already proxy to serves
// the same list from an in-memory snapshot over HTTP, so we ask it first and
// fall back to the CLI only when the web server is unreachable or serves a
// different profile (CLI-first stays the contract, exec becomes the exception).
// A short TTL cache in front collapses the many per-request findSession lookups
// into at most one upstream fetch per listCacheTTL.
//
// On griffin there is no web server and the CLI takes 3 to 13 s for 234 sessions (27 December 2026).
// Every request then waited for the one before it, and each gave up after its own 10 s and killed the
// run that the next one needed. So one run serves everybody, nobody's patience ends it, and a request
// that only reads gets the last list at once while the next one is made.

// listCacheTTL bounds staleness of the session list served to findSession and
// the endpoints. Shorter than the 6s watcher sweep so the watcher itself always
// refetches; long enough to absorb the PWA's 3s activity probes.
const listCacheTTL = 2500 * time.Millisecond

// adeckWebTimeout caps the HTTP list fetch; the CLI fallback has its own
// caller-supplied deadline.
const adeckWebTimeout = 4 * time.Second

const (
	listStaleMax = time.Minute      // a list for looking things up may be this old; an action on a prompt gets a fresh one
	listNowMax   = 15 * time.Second // for an action: the run may have begun this long before it was asked, not longer
	listFetchFor = 90 * time.Second // one run, whoever waits for it
)

type listCacheEntry struct {
	sessions []sessionInfo
	at       time.Time
	from     time.Time // when the run that made it began
}

type listCache struct {
	mu     sync.Mutex
	m      map[string]listCacheEntry
	flight map[string]*listFlight // the run under way, per profile
	took   time.Duration          // the last run
	tried  map[string]time.Time   // when the last run ended, also a failed one
}

type listFlight struct {
	done chan struct{}
	err  error
}

func newListCache() *listCache {
	return &listCache{m: map[string]listCacheEntry{}, flight: map[string]*listFlight{}, tried: map[string]time.Time{}}
}

// menuSessionWire is the subset of agent-deck web's MenuSession we consume
// (GET /api/sessions). Field names are the web API's camelCase, mapped onto the
// CLI-shaped sessionInfo the rest of the daemon speaks.
type menuSessionWire struct {
	ID              string `json:"id"`
	Title           string `json:"title"`
	Tool            string `json:"tool"`
	Command         string `json:"command"`
	Wrapper         string `json:"wrapper"`
	Status          string `json:"status"`
	GroupPath       string `json:"groupPath"`
	ProjectPath     string `json:"projectPath"`
	TmuxSession     string `json:"tmuxSession"`
	TmuxSocketName  string `json:"tmuxSocketName"`
	Model           string `json:"model"`
	ClaudeSessionID string `json:"claudeSessionId"`
	CodexSessionID  string `json:"codexSessionId"`
	OpenCodeSessID  string `json:"opencodeSessionId"`
	SSHHost         string `json:"sshHost"`
	LastActivityAt  string `json:"lastActivityAt"` // fork build; absent upstream
	ArchivedAt      string `json:"archivedAt"`
}

type sessionsWireResp struct {
	Sessions []menuSessionWire `json:"sessions"`
	Profile  string            `json:"profile"`
}

func mapMenuSession(m menuSessionWire, profile string) sessionInfo {
	return sessionInfo{
		ID:                m.ID,
		Title:             m.Title,
		Path:              m.ProjectPath,
		Group:             m.GroupPath,
		Tool:              m.Tool,
		plainClaude:       directClaude(m.Tool, m.Command, m.Wrapper),
		Status:            m.Status,
		TmuxSession:       m.TmuxSession,
		TmuxSocket:        m.TmuxSocketName,
		Profile:           profile,
		Model:             m.Model,
		ClaudeSessionID:   m.ClaudeSessionID,
		CodexSessionID:    m.CodexSessionID,
		OpenCodeSessionID: m.OpenCodeSessID,
		SSHHost:           m.SSHHost,
		LastActivityAt:    m.LastActivityAt,
		Archived:          m.ArchivedAt != "" && !strings.HasPrefix(m.ArchivedAt, "0001-"),
	}
}

// httpListSessions fetches the session list from the agent-deck web server the
// daemon already proxies to. Returns the sessions and the profile that server
// is bound to (it serves exactly one).
func (s *server) httpListSessions(ctx context.Context) ([]sessionInfo, string, error) {
	ctx, cancel := context.WithTimeout(ctx, adeckWebTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, s.cfg.agentdeckURL+"/api/sessions", nil)
	if err != nil {
		return nil, "", err
	}
	req.Header.Set("Authorization", "Bearer "+s.cfg.token)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, "", fmt.Errorf("agent-deck web /api/sessions: %s", resp.Status)
	}
	var wire sessionsWireResp
	if err := json.NewDecoder(resp.Body).Decode(&wire); err != nil {
		return nil, "", fmt.Errorf("decode /api/sessions: %w", err)
	}
	out := make([]sessionInfo, 0, len(wire.Sessions))
	for _, m := range wire.Sessions {
		out = append(out, mapMenuSession(m, wire.Profile))
	}
	return out, wire.Profile, nil
}

// listSessions returns the session list for the context's profile, at most listStaleMax old: a TTL
// cache in front of the agent-deck web HTTP list (when it serves that profile) or the stock CLI. An
// older list is returned at once and renewed behind it. Callers get a fresh copy — handleSessions
// mutates elements in place, and the cache must not see that.
func (s *server) listSessions(ctx context.Context) ([]sessionInfo, error) {
	return s.listSessionsMax(ctx, listStaleMax)
}

// listIsNew: no session can have been restarted unseen since long.
func (s *server) listIsNew(profile string) bool {
	s.lists.mu.Lock()
	defer s.lists.mu.Unlock()
	return time.Since(s.lists.m[profile].at) < 2*watchInterval
}

// listAt is when the list that is held for this profile came in.
func (s *server) listAt(profile string) time.Time {
	s.lists.mu.Lock()
	defer s.lists.mu.Unlock()
	return s.lists.m[profile].at
}

// listSessionsMax waits for a new list when the last one is older than stale.
func (s *server) listSessionsMax(ctx context.Context, stale time.Duration) ([]sessionInfo, error) {
	profile := profileFrom(ctx, s.cfg.profile)
	c := s.lists
	asked := time.Now()
	for {
		c.mu.Lock()
		e, ok := c.m[profile]
		age := time.Since(e.at)
		// a list that was made after this call began is as new as can be, however long the run took
		if ok && (age < stale || (age < listCacheTTL || e.at.After(asked)) && (e.from.IsZero() || asked.Sub(e.from) < listNowMax)) {
			// not one run after the other: at most half of the time
			if pause := max(listCacheTTL, min(c.took, listStaleMax/2)); age >= pause && time.Since(c.tried[profile]) >= pause {
				s.fetchListLocked(ctx, profile)
			}
			out := append([]sessionInfo(nil), e.sessions...)
			c.mu.Unlock()
			return out, nil
		}
		f := s.fetchListLocked(ctx, profile)
		c.mu.Unlock()
		select {
		case <-f.done:
			if f.err != nil {
				return nil, f.err
			}
		case <-ctx.Done():
			return nil, fmt.Errorf("session list: %w", ctx.Err())
		}
	}
}

// fetchListLocked starts the one run for this profile, or joins it. Caller holds lists.mu.
func (s *server) fetchListLocked(ctx context.Context, profile string) *listFlight {
	c := s.lists
	if f := c.flight[profile]; f != nil {
		return f
	}
	f := &listFlight{done: make(chan struct{})}
	c.flight[profile] = f
	run, cancel := context.WithTimeout(context.WithoutCancel(ctx), listFetchFor)
	go func() {
		defer cancel()
		start := time.Now()
		sessions, got, err := s.httpListSessions(run)
		if err != nil || got != profile {
			// Web server down, or bound to another profile than the one requested:
			// shell the CLI (profile-scoped via the global -p flag).
			sessions, err = s.cliListSessions(run)
		}
		c.mu.Lock()
		defer c.mu.Unlock()
		delete(c.flight, profile)
		c.tried[profile] = time.Now()
		if err == nil {
			c.m[profile] = listCacheEntry{sessions: sessions, at: time.Now(), from: start}
			c.took = time.Since(start)
		}
		f.err = err
		close(f.done)
	}()
	return f
}
