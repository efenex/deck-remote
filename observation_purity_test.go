package main

import (
	"context"
	"path/filepath"
	"sync"
	"testing"
)

// seen is local to runWatcher, outside the adapter's reach. Spy on every
// other publication surface, including the two paths that can be transient.
func TestObservePure(t *testing.T) {
	for _, tool := range observedTools {
		t.Run(tool, func(t *testing.T) {
			s, se, pane := observationFixture(t, tool)
			s.hub.tap = func(any) { t.Error("observe published SSE") }
			s.push = &pushManager{prefs: pushPrefs{Approve: true, Finished: true, Stall: true}, onNotify: func(notification) { t.Error("observe sent push") }}
			req := codexPendingRequest{RequestID: "r", Text: "Inspect the synthetic service."}
			s.codexReqs.add(se.ID, req)
			adapter := s.adapterFor(se)
			start := make(chan struct{})
			var wg sync.WaitGroup
			for range 100 {
				wg.Go(func() {
					<-start
					obs, err := adapter.observe(context.Background(), se, pane, true)
					if err != nil || obs.DegradedReason != "" || obs.sampledAt.IsZero() || obs.LastReply == "" || obs.Activity.Stalled {
						t.Errorf("bad sample: %v, %q, time=%v reply=%q stalled=%t", err, obs.DegradedReason, obs.sampledAt, obs.LastReply, obs.Activity.Stalled)
						return
					}
					switch tool {
					case "claude":
						c := obs.claude
						if c == nil || c.transcriptID != "cid" || filepath.Base(c.path) != "cid.jsonl" || c.mtime.IsZero() || c.size == 0 || !c.next.valid {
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
			for name, n := range map[string]int{
				"acts": len(s.acts.m), "attn": len(s.attn.m), "replies": len(s.replies.m),
				"hub": len(s.hub.clients), "push": len(s.push.subs), "notifications": len(s.push.notifs), "bindings": len(s.oc.binding),
			} {
				if n != 0 {
					t.Errorf("observe mutated %s (%d entries)", name, n)
				}
			}
			if got := s.codexReqs.m[se.ID]; len(s.codexReqs.m) != 1 || len(got) != 1 || got[0] != req {
				t.Error("observe mutated codexReqs")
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
