package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"
)

const obsDir = "testdata/observation/"

func observationFixture(t *testing.T, tool string) (*server, sessionInfo, string) {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("CLAUDE_CONFIG_DIR", filepath.Join(home, "claude"))
	s := testServer(t, config{homeDir: home, bin: "/nonexistent", tmuxBin: "/nonexistent"})
	se := sessionInfo{ID: "fixture", Tool: tool, Path: home}
	var pane string
	switch tool {
	case "claude":
		se.ClaudeSessionID = "cid"
		dir := filepath.Join(claudeConfigDir(), "projects", convertToClaudeDirName(home))
		mustMkdir(t, dir)
		mustWrite(t, filepath.Join(dir, "cid.jsonl"), mustRead(t, obsDir+"claude.jsonl"))
		pane = mustRead(t, obsDir+"claude.txt")
	case "codex":
		se.CodexSessionID = codex164ID
		path := writeRollout(t, filepath.Join(home, ".codex"), codex164ID, codex164ID)
		mustWrite(t, path, mustRead(t, fixturePath("normal-0164.jsonl")))
		pane = mustRead(t, obsDir+"codex.txt")
	case "pi":
		dir := filepath.Join(home, ".pi", "agent-deck", se.ID)
		mustMkdir(t, dir)
		mustWrite(t, filepath.Join(dir, "session.jsonl"), readFixture(t, "session.jsonl"))
		pane = readFixture(t, "pane-working.txt")
	case "opencode":
		f := &fakeOpencode{
			sessions: []ocSession{mkOcSession("ses_b", home, time.Unix(100, 0))},
			active:   true, perms: []ocPermission{{ID: "per_1", Action: "shell", Resources: []string{"echo hello"}}},
		}
		mustWrite(t, filepath.Join(home, "service.json"), `{"url":"http://fixture","password":"pw","pid":1}`)
		s.oc.path = filepath.Join(home, "service.json")
		s.oc.http.Transport = fixtureTransport{f.handler(t)}
	}
	s.lists.m[s.cfg.profile] = listCacheEntry{sessions: []sessionInfo{se}, at: time.Now().Add(time.Hour)}
	return s, se, pane
}

var observedTools = []string{"claude", "codex", "opencode", "pi"}

// Recorded through Snapshot on 7ed8f4b. Include the internal progress fields
// and request correlation keys omitted from the JSON projection.
func TestObservationGolden(t *testing.T) {
	for _, tool := range observedTools {
		t.Run(tool, func(t *testing.T) {
			s, se, pane := observationFixture(t, tool)
			snap, err := s.snapshot(context.Background(), se, pane, true)
			if err != nil {
				t.Fatal(err)
			}
			type key struct {
				TurnID string
				Seq    int64
			}
			var keys []key
			for _, m := range snap.Messages {
				keys = append(keys, key{m.TurnID, m.Seq})
			}
			data, err := json.MarshalIndent(struct {
				harnessSnapshot
				Keys                  []key
				StallKey              string
				StallKeySet, Replayed bool
			}{snap, keys, snap.Activity.stallKey, snap.Activity.stallKeySet, snap.Activity.replayed}, "", "  ")
			if err != nil {
				t.Fatal(err)
			}
			got := string(data) + "\n"
			path := obsDir + tool + ".golden.json"
			if want := mustRead(t, path); got != want {
				t.Fatalf("snapshot differs from %s\n%s", path, got)
			}
		})
	}
}

// The threshold is two. A cached read must neither advance nor reset a run.
// Age the entry explicitly so the test never has to sleep for activityFreshFor.
func TestLegacyStallTransitions(t *testing.T) {
	s, se, pane := observationFixture(t, "claude")
	s.pulse = nil
	file := filepath.Join(se.Path, "pane")
	mustWrite(t, file, pane)
	t.Setenv("S1_PANE", file)
	s.cfg.tmuxBin, _ = fakeTmux(t, `case "$1" in
 list-panes) echo fixture;;
 capture-pane) cat "$S1_PANE";;
 *) exit 1;;
 esac`)
	se.TmuxSession = "fixture"
	s.lists.m[s.cfg.profile].sessions[0] = se
	ctx := context.Background()
	sweep := func() { s.sweep(ctx, nil, false) }
	expire := func() {
		st, _ := s.acts.get(se.ID)
		st.updatedAt = time.Time{}
		s.acts.m[se.ID] = st
	}
	get := func(want bool) {
		w := httptest.NewRecorder()
		s.handleActivity(w, httptest.NewRequest("GET", "/api/rc/activity?id=fixture", nil))
		var a activityInfo
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &a) != nil || !a.Working || a.Stalled != want {
			t.Fatalf("GET: %s", w.Body)
		}
	}
	check := func(count int, stalled bool) {
		t.Helper()
		st, ok := s.acts.get(se.ID)
		if !ok || st.sameCount != count || st.Stalled != stalled {
			t.Fatalf("want count=%d stalled=%v, got %+v", count, stalled, st)
		}
	}
	sweep()
	check(1, false)
	get(false)
	check(1, false)
	expire()
	get(true)
	check(2, true)
	sweep()
	check(3, true)
	mustWrite(t, file, "✽ Writing… (2m · ↓ 3k tokens)\n")
	expire()
	if _, _, err := s.buildSessions(ctx, true); err != nil {
		t.Fatal(err)
	}
	check(3, true) // the list captures nothing, so it is no poll
	sweep()
	check(1, false)
	sweep()
	check(2, true)
	mustWrite(t, file, "idle\n")
	sweep()
	check(0, false)
	mustWrite(t, file, pane)
	expire()
	s.liveActivity(ctx, se)
	check(1, false)
	sweep()
	check(2, true)
}

type fixtureTransport struct{ http.Handler }

func (f fixtureTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	w := httptest.NewRecorder()
	f.ServeHTTP(w, r)
	return w.Result(), nil
}
