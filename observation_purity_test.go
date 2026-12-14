package main

import (
	"context"
	"maps"
	"path/filepath"
	"reflect"
	"slices"
	"sync"
	"testing"
	"time"
)

// cacheView is a deep copy of every cache observe could reach, so the spy sees
// an overwrite, delete or reset of an existing entry and not only a new one.
type cacheView struct {
	acts      map[string]activityState
	attn      map[string]attentionInfo
	replies   map[string]replyState
	entries   map[string]*replyEntry // DeepEqual follows pointers; identity is checked separately
	bindings  map[string]ocBinding
	codexReqs map[string][]codexPendingRequest
	hub, subs int
	notifs    int
}

func viewCaches(s *server) cacheView {
	v := cacheView{
		acts: maps.Clone(s.acts.m), attn: map[string]attentionInfo{}, replies: map[string]replyState{},
		entries: map[string]*replyEntry{}, bindings: maps.Clone(s.oc.binding), codexReqs: map[string][]codexPendingRequest{},
		hub: len(s.hub.clients), subs: len(s.push.subs), notifs: len(s.push.notifs),
	}
	for id, a := range s.attn.m {
		a.Actions, a.Questions = slices.Clone(a.Actions), slices.Clone(a.Questions)
		v.attn[id] = a
	}
	for id, e := range s.replies.m {
		v.replies[id], v.entries[id] = e.replyState, e
	}
	for id, reqs := range s.codexReqs.m {
		v.codexReqs[id] = slices.Clone(reqs)
	}
	return v
}

// seedCaches fills every cache for the observed session and a sibling. The
// observed session's entries are stale or empty, so each adapter still takes
// its discovery path: an expired binding, an aged activity, a zero reply.
func seedCaches(s *server, se sessionInfo) {
	old := time.Now().Add(-time.Hour)
	for _, id := range []string{se.ID, "sibling"} {
		s.acts.m[id] = activityState{Working: true, Activity: "seeded", lastActivity: "seeded", sameCount: 1, updatedAt: old, observedAt: old}
		s.attn.m[id] = attentionInfo{Pending: true, Kind: "approval", ID: "seeded-" + id, Actions: []string{"approve-once"}}
		s.oc.binding[id] = ocBinding{sessionID: "ses_seeded", at: old}
		s.codexReqs.add(id, codexPendingRequest{RequestID: "seeded-" + id, Text: "Seeded request."})
	}
	s.replies.m[se.ID] = &replyEntry{}
	s.replies.m["sibling"] = &replyEntry{replyState: replyState{claudeID: "sibling", valid: true, envAt: old}}
}

// seen is local to runWatcher, outside the adapter's reach. Spy on every
// other publication surface, including the two paths that can be transient.
func TestObservePure(t *testing.T) {
	type pureCase struct {
		name, tool     string
		paneOK, seeded bool
		n              int
	}
	var cases []pureCase
	for _, tool := range observedTools {
		cases = append(cases, pureCase{tool, tool, true, false, 100}, pureCase{tool + "/seeded", tool, true, true, 100})
	}
	// Without a pane Claude captures one itself through paneFor.
	cases = append(cases, pureCase{"claude/nopane", "claude", false, false, 20}, pureCase{"claude/nopane/seeded", "claude", false, true, 20})
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			tool := c.tool
			s, se, pane := observationFixture(t, tool)
			s.hub.tap = func(any) { t.Error("observe published SSE") }
			s.push = &pushManager{prefs: pushPrefs{Approve: true, Finished: true, Stall: true}, onNotify: func(notification) { t.Error("observe sent push") }}
			req := codexPendingRequest{RequestID: "r", Text: "Inspect the synthetic service."}
			s.codexReqs.add(se.ID, req)
			if c.seeded {
				seedCaches(s, se)
			}
			if !c.paneOK {
				file := filepath.Join(se.Path, "pane")
				mustWrite(t, file, pane)
				t.Setenv("S1_PANE", file)
				s.cfg.tmuxBin, _ = fakeTmux(t, `case "$1" in
 capture-pane) cat "$S1_PANE";;
 *) exit 1;;
 esac`)
				se.TmuxSession = "fixture"
				pane = ""
			}
			before := viewCaches(s)
			adapter := s.adapterFor(se)
			start := make(chan struct{})
			var wg sync.WaitGroup
			for range c.n {
				wg.Go(func() {
					<-start
					obs, err := adapter.observe(context.Background(), se, pane, c.paneOK)
					if err != nil || obs.DegradedReason != "" || obs.sampledAt.IsZero() || obs.LastReply == "" || obs.Activity.Stalled {
						t.Errorf("bad sample: %v, %q, time=%v reply=%q stalled=%t", err, obs.DegradedReason, obs.sampledAt, obs.LastReply, obs.Activity.Stalled)
						return
					}
					if !c.paneOK && (!obs.captured || obs.paneErr != nil || !obs.Attention.Unavailable) {
						t.Errorf("no pane: captured=%t err=%v attention=%+v", obs.captured, obs.paneErr, obs.Attention)
					}
					switch tool {
					case "claude":
						cl := obs.claude
						if cl == nil || cl.transcriptID != "cid" || filepath.Base(cl.path) != "cid.jsonl" || cl.mtime.IsZero() || cl.size == 0 || !cl.next.valid {
							t.Error("missing Claude transcript evidence")
						}
					case "codex":
						if len(obs.rolloutPaths) != 1 || filepath.Ext(obs.rolloutPaths[0]) != ".jsonl" {
							t.Error("missing rollout")
						}
					case "opencode":
						src := obs.opencode
						if src == nil || src.url != "http://fixture" || src.pid != 1 || src.sessionID != "ses_b" || src.binding == nil || src.binding.sessionID != src.sessionID {
							t.Error("missing OpenCode discovery")
						}
					}
				})
			}
			close(start)
			wg.Wait()
			after := viewCaches(s)
			for id, e := range before.entries {
				if after.entries[id] != e {
					t.Errorf("observe replaced the reply entry for %s", id)
				}
			}
			if !reflect.DeepEqual(before, after) {
				t.Errorf("observe mutated a cache:\nbefore %+v\nafter  %+v", before, after)
			}
		})
	}
}

// A corrected ID must feed the tabbed menu within the same sample, even
// though neither the discovery nor its CLI throttle has been published yet.
func TestObserveClaudeMenu(t *testing.T) {
	s, se, _ := observationFixture(t, "claude")
	dir := filepath.Join(claudeConfigDir(), "projects", convertToClaudeDirName(se.Path))
	mustWrite(t, filepath.Join(dir, "cid.jsonl"), "")
	mustWrite(t, filepath.Join(dir, "real.jsonl"), mustRead(t, "testdata/claude/askq-pending.jsonl"))
	s.cfg.bin, _ = fakeTmux(t, `echo '{"claude_session_id":"real","content":"corrected"}'`)
	obs, err := s.adapterFor(se).observe(context.Background(), se, askFixturePane(t), true)
	if err != nil || len(obs.Attention.Questions) != 3 || obs.Attention.ReadOnly || len(s.replies.m) != 0 {
		t.Fatalf("before apply: %+v %v", obs.Attention, err)
	}
	s.applyLegacy(se, obs, legacyRead)
	if e := s.replies.read(se.ID); e.claudeID != "real" || e.cliAt.IsZero() {
		t.Fatal("missing cache update")
	}
}

func TestObserveFailedPane(t *testing.T) {
	s, se, _ := observationFixture(t, "claude")
	st := activityState{Working: true, Stalled: true, PromptSuggestion: "stale", sameCount: 3}
	s.acts.m[se.ID] = st
	obs, err := s.adapterFor(se).observe(context.Background(), se, "", false)
	if err != nil || obs.paneErr == nil || obs.Activity.Stalled || !obs.Attention.Unavailable {
		t.Fatal("missing pane failure or already folded")
	}
	snap, after := s.applyLegacy(se, obs, legacySweep)
	if !snap.Activity.Stalled || snap.Activity.PromptSuggestion != "" || after != st {
		t.Fatal("failed scrape changed stall or served stale suggestion")
	}
}

func TestConcurrentReplyThrottle(t *testing.T) {
	s, se, _ := observationFixture(t, "claude")
	se.ClaudeSessionID = ""
	s.cfg.bin, _ = fakeTmux(t, `echo '{}'`)
	s.cfg.tmuxBin, _ = fakeTmux(t, `exit 1`)
	se.TmuxSession = "fixture"
	var wg sync.WaitGroup
	for range 25 {
		wg.Go(func() { _, _ = s.claudeReply(context.Background(), se) })
		wg.Go(func() { _, _ = s.snapshot(context.Background(), se, "idle", true) })
	}
	wg.Wait()
	if s.execTmux.Load() != 1 || s.execAdeck.Load() != 1 {
		t.Fatalf("tmux=%d agent-deck=%d", s.execTmux.Load(), s.execAdeck.Load())
	}
}
