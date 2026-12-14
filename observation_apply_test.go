package main

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
)

// The Codex stall key is the pane's "esc to interrupt" progress line, not the
// rollout's activity label, and a pending approval leaves it empty.
func TestCodexSweepStallKey(t *testing.T) {
	s, se, _ := observationFixture(t, "codex")
	s.pulse = nil
	rollout := writeRollout(t, filepath.Join(se.Path, ".codex"), codex164ID, codex164ID)
	mustWrite(t, rollout, mustRead(t, rollout)+
		`{"timestamp":"2026-07-10T10:00:01Z","type":"event_msg","payload":{"type":"task_started","turn_id":"turn-1"}}
{"timestamp":"2026-07-10T10:00:02Z","type":"event_msg","payload":{"type":"user_message","message":"run the suite"}}
{"timestamp":"2026-07-10T10:00:03Z","type":"event_msg","payload":{"type":"agent_message","message":"Running tests","phase":"commentary"}}
`)
	file := filepath.Join(se.Path, "pane")
	t.Setenv("S1_PANE", file)
	s.cfg.tmuxBin, _ = fakeTmux(t, `case "$1" in
 list-panes) echo fixture;;
 capture-pane) cat "$S1_PANE";;
 *) exit 1;;
 esac`)
	se.TmuxSession = "fixture"
	s.lists.m[s.cfg.profile].sessions[0] = se
	progress := func(sec int) string { return fmt.Sprintf("working · %ds · esc to interrupt", sec) }
	step := func(pane string, pending, stalled bool, key string) {
		t.Helper()
		mustWrite(t, file, pane+"\n")
		s.sweep(context.Background(), nil, false)
		st, ok := s.acts.get(se.ID)
		attn, _ := s.attn.get(se.ID)
		if !ok || !st.Working || st.Activity != "Running tests" || attn.Pending != pending {
			t.Fatalf("pending=%t, got %+v", attn.Pending, st)
		}
		if st.Stalled != stalled {
			t.Fatalf("want stalled=%t, got stalled=%t (key %q, count %d)", stalled, st.Stalled, st.lastActivity, st.sameCount)
		}
		if st.lastActivity != key {
			t.Fatalf("want key %q, got %q", key, st.lastActivity)
		}
	}
	// Same label throughout: only the pane progress decides.
	step(progress(10), false, false, progress(10))
	step(progress(12), false, false, progress(12))
	step(progress(14), false, false, progress(14))
	step(progress(14), false, true, progress(14))
	// The same progress line above an approval dialog must not count.
	step(progress(14)+"\n"+mustRead(t, obsDir+"codex.txt"), true, false, "")
}

type countingTransport struct {
	inner http.RoundTripper
	lists atomic.Int32 // GET /api/session: the directory listing behind discovery
}

func (c *countingTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	if r.Method == http.MethodGet && r.URL.Path == "/api/session" {
		c.lists.Add(1)
	}
	return c.inner.RoundTrip(r)
}

// applyLegacy stores the binding an OpenCode observation discovered, so the
// next read reuses it instead of listing the directory again.
func TestOpencodeObservedBindingStored(t *testing.T) {
	s, se, _ := observationFixture(t, "opencode")
	ct := &countingTransport{inner: s.oc.http.Transport}
	s.oc.http.Transport = ct
	for i := range 2 {
		snap, err := s.snapshot(context.Background(), se, "", false)
		if err != nil || snap.DegradedReason != "" || !snap.Attention.Pending {
			t.Fatalf("read %d: %+v %v", i, snap, err)
		}
		s.oc.mu.Lock()
		b, ok := s.oc.binding[se.ID]
		s.oc.mu.Unlock()
		if !ok || b.sessionID != "ses_b" || b.at.IsZero() {
			t.Fatalf("read %d: binding not stored: %+v", i, b)
		}
		if n := ct.lists.Load(); n != 1 {
			t.Fatalf("read %d: %d session listings, want 1", i, n)
		}
	}
}

// A sweep that cannot read the harness withdraws any pending attention, once.
func TestDegradedSweepClearsAttention(t *testing.T) {
	s, se, _ := observationFixture(t, "codex")
	s.pulse = nil
	s.attn.swap(se.ID, attentionInfo{Pending: true, Kind: "approval", ID: "seeded"})
	var mu sync.Mutex
	var events []map[string]any
	s.hub.tap = func(e any) {
		if m, ok := e.(map[string]any); ok && m["type"] == "attention" {
			mu.Lock()
			events = append(events, m)
			mu.Unlock()
		}
	}
	rollout := writeRollout(t, filepath.Join(se.Path, ".codex"), codex164ID, codex164ID)
	if err := os.Remove(rollout); err != nil {
		t.Fatal(err)
	}
	if obs, err := s.adapterFor(se).observe(context.Background(), se, "", false); err != nil || obs.DegradedReason == "" {
		t.Fatalf("adapter did not degrade: %v", err)
	}
	for range 2 {
		s.sweep(context.Background(), nil, false)
	}
	attn, ok := s.attn.get(se.ID)
	mu.Lock()
	defer mu.Unlock()
	if !ok || attn.Pending || attn.ID != "" {
		t.Fatalf("attention not cleared: %+v", attn)
	}
	if len(events) != 1 || events[0]["sessionId"] != se.ID || events[0]["pending"] != false {
		t.Fatalf("attention events: %v", events)
	}
}
