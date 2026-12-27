package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// 27 December 2026: `agent-deck list` took longer than anybody waited. Each request killed the run and
// the next one began again, all of them in one line.
func TestSlowSessionList(t *testing.T) {
	dir := t.TempDir()
	bin := filepath.Join(dir, "agent-deck")
	body := "#!/bin/sh\necho run >> " + dir + "/runs\nwhile [ ! -e " + dir + "/go ]; do sleep 0.01; done\necho '[{\"id\":\"s1\",\"title\":\"new\",\"tool\":\"claude\"}]'\n"
	if err := os.WriteFile(bin, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
	s := testServer(t, config{bin: bin, token: "tok"})
	brief := func() context.Context {
		ctx, cancel := context.WithTimeout(context.Background(), 60*time.Millisecond)
		t.Cleanup(cancel)
		return ctx
	}
	// nothing yet: ten impatient requests at once, and one run that goes on without them
	errs := make(chan error, 10)
	start := time.Now()
	for range cap(errs) {
		go func() { _, err := s.findSession(brief(), "s1"); errs <- err }()
	}
	for range cap(errs) {
		if <-errs == nil {
			t.Fatal("a list from nowhere")
		}
	}
	if d := time.Since(start); d > 2*time.Second {
		t.Fatalf("they waited for each other: %v", d)
	}
	mustWrite(t, dir+"/go", "")
	if se, err := s.findSession(context.Background(), "s1"); err != nil || se.Title != "new" || s.execAdeck.Load() != 1 {
		t.Fatalf("%+v %v, %d runs", se, err, s.execAdeck.Load())
	}

	// a list of half a minute old: at once for a look, not for keys in a session
	_ = os.Remove(dir + "/go")
	s.lists.mu.Lock()
	s.lists.m["default"] = listCacheEntry{sessions: []sessionInfo{{ID: "s1", Title: "old"}}, at: time.Now().Add(-30 * time.Second)}
	s.lists.tried = map[string]time.Time{}
	s.lists.mu.Unlock()
	for range 3 {
		if se, err := s.findSession(brief(), "s1"); err != nil || se.Title != "old" {
			t.Fatalf("a look: %+v %v", se, err)
		}
	}
	if s.listIsNew("default") {
		t.Fatal("the watcher takes it for a new one")
	}
	if _, err := s.findSessionNow(brief(), "s1"); err == nil {
		t.Fatal("an old list for an action")
	}
	mustWrite(t, dir+"/go", "")
	if se, err := s.findSessionNow(context.Background(), "s1"); err != nil || se.Title != "new" || s.execAdeck.Load() != 2 {
		t.Fatalf("%+v %v, %d runs", se, err, s.execAdeck.Load())
	}
	// older than a minute is no answer to anything
	s.lists.mu.Lock()
	s.lists.m["default"] = listCacheEntry{sessions: []sessionInfo{{ID: "s1", Title: "old"}}, at: time.Now().Add(-listStaleMax)}
	s.lists.mu.Unlock()
	if se, err := s.findSession(context.Background(), "s1"); err != nil || se.Title != "new" {
		t.Fatalf("%+v %v", se, err)
	}
	// a run that began long before the action was asked for is no list for it
	s.lists.mu.Lock()
	s.lists.m["default"] = listCacheEntry{sessions: []sessionInfo{{ID: "s1", Title: "old"}}, at: time.Now(), from: time.Now().Add(-listNowMax)}
	s.lists.mu.Unlock()
	if se, err := s.findSessionNow(context.Background(), "s1"); err != nil || se.Title != "new" {
		t.Fatalf("%+v %v", se, err)
	}
}

// The list never waits for a tmux slot: what the watcher saw last, or nothing yet.
func TestSessionListTakesActivityFromMemory(t *testing.T) {
	s := testServer(t, config{bin: "/nonexistent", token: "tok", homeDir: t.TempDir()})
	s.tmux.interval = time.Hour // one slot, and then none for the rest of this test
	list := []sessionInfo{{ID: "a", Tool: "claude", TmuxSession: "a"}, {ID: "b", Tool: "claude", TmuxSession: "b"}, {ID: "c", Tool: "claude", TmuxSession: "c"}}
	s.lists.m["default"] = listCacheEntry{sessions: list, at: time.Now().Add(time.Hour)}
	old := time.Now().Add(-time.Minute)
	s.acts.m["b"] = activityState{Working: true, Activity: "Thinking", updatedAt: old, observedAt: old}
	start := time.Now()
	body, _, err := s.buildSessions(context.Background(), true)
	if err != nil {
		t.Fatal(err)
	}
	var out struct {
		Sessions []struct {
			ID, Activity string
			Working      bool
		}
	}
	if err := json.Unmarshal(body, &out); err != nil || len(out.Sessions) != 3 {
		t.Fatalf("%v %s", err, body)
	}
	for _, se := range out.Sessions {
		if se.Working != (se.ID == "b") || (se.Activity == "Thinking") != (se.ID == "b") {
			t.Errorf("%+v", se)
		}
	}
	if n := s.execTmux.Load(); n != 0 || time.Since(start) > 3*time.Second {
		t.Fatalf("%d captures, %v", n, time.Since(start))
	}
	if st, _ := s.acts.get("b"); !st.updatedAt.Equal(old) {
		t.Fatal("a look at the list makes it look fresh")
	}
}
