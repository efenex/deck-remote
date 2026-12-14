package main

import (
	"context"
	"time"
)

// observation holds the parsed sample before stall counting. Cached display
// state and proposed cache changes travel separately from the activity input.
// Some callers need only a reply, activity or binding and must not fetch the rest.
type observation struct {
	harnessSnapshot
	sampledAt     time.Time
	claude        *claudeReplySample
	rolloutPaths  []string
	codexProgress string
	opencode      *ocSource

	captured    bool // Claude parsed a new pane (including an on-demand capture)
	cachedStall bool
	paneErr     error
}

type legacyCaller int

const (
	legacyRead legacyCaller = iota
	legacySweep
)

func (s *server) snapshot(ctx context.Context, se sessionInfo, pane string, paneOK bool) (harnessSnapshot, error) {
	snap, _, err := s.observeAndApply(ctx, se, pane, paneOK, legacyRead)
	return snap, err
}

func (s *server) observeAndApply(ctx context.Context, se sessionInfo, pane string, paneOK bool, caller legacyCaller) (harnessSnapshot, activityState, error) {
	// Preserve the per-ID throttle across concurrent sweep, list and reply reads.
	if se.Tool == "claude" {
		e := s.replies.entry(se.ID)
		e.mu.Lock()
		defer e.mu.Unlock()
	}
	obs, err := s.adapterFor(se).observe(ctx, se, pane, paneOK)
	if err != nil {
		if caller == legacySweep {
			s.applyLegacy(se, observation{harnessSnapshot: harnessSnapshot{DegradedReason: err.Error()}}, caller)
		}
		return obs.harnessSnapshot, activityState{}, err
	}
	snap, st := s.applyLegacy(se, obs, caller)
	return snap, st, nil
}

// applyLegacy preserves the original caller-dependent folds. Claude counts
// every successful pane parse, even on a read. Other adapters count sweeps
// only. A degraded sweep clears attention without advancing activity.
func (s *server) applyLegacy(se sessionInfo, obs observation, caller legacyCaller) (harnessSnapshot, activityState) {
	snap := obs.harnessSnapshot
	var st activityState
	if obs.claude != nil {
		s.replies.store(se.ID, obs.claude.next)
	}
	if src := obs.opencode; src != nil && src.binding != nil {
		s.oc.mu.Lock()
		s.oc.binding[se.ID] = *src.binding
		s.oc.mu.Unlock()
	}
	if snap.DegradedReason != "" {
		if caller == legacySweep {
			s.noteAttention(se.ID, attentionInfo{})
		}
		return snap, st
	}

	if obs.captured || (caller == legacySweep && se.Tool != "claude") {
		if se.Tool == "codex" {
			snap.Activity.stallKeySet = true
			snap.Activity.stallKey = obs.codexProgress
		}
		st = s.acts.update(se.ID, snap.Activity)
		snap.Activity.Stalled = st.Stalled
	} else {
		snap.Activity.Stalled = obs.cachedStall
	}
	if caller == legacySweep {
		if se.Tool == "claude" {
			st, _ = s.acts.get(se.ID)
		}
		s.noteAttention(se.ID, snap.Attention)
	}
	return snap, st
}
