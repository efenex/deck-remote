package main

import (
	"bytes"
	"context"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// The tests build fake homes; a host XDG_DATA_HOME would point outside them.
func TestMain(m *testing.M) {
	_ = os.Unsetenv("XDG_DATA_HOME")
	os.Exit(m.Run())
}

// seedStore writes <root>/profiles/<profile>/state.db with n session rows.
func seedStore(t *testing.T, root, profile string, n int) {
	t.Helper()
	bin, err := exec.LookPath("sqlite3")
	if err != nil {
		t.Skip("no sqlite3 binary")
	}
	dir := filepath.Join(root, "profiles", profile)
	mustMkdir(t, dir)
	sql := "create table instances (id TEXT PRIMARY KEY);"
	for i := range n {
		sql += "insert into instances values ('i" + strconv.Itoa(i) + "');"
	}
	if out, err := exec.Command(bin, filepath.Join(dir, "state.db"), sql).CombinedOutput(); err != nil {
		t.Fatalf("seed: %v %s", err, out)
	}
}

// seedBroken writes a default store that sqlite cannot open.
func seedBroken(t *testing.T, root string) {
	t.Helper()
	mustMkdir(t, filepath.Join(root, "profiles", "default"))
	mustWrite(t, filepath.Join(root, "profiles", "default", "state.db"), "not a database")
}

// statuslineDBOf returns the database the statusline store reads for profile.
func statuslineDBOf(t *testing.T, st *statuslineStore, profile string) string {
	t.Helper()
	got := ""
	st.run = func(_ context.Context, db string) ([]byte, error) { got = db; return nil, nil }
	delete(st.m, profile) // past the TTL cache
	st.snapshot(context.Background(), profile)
	return got
}

func TestStatuslineFollowsAgentDeckStoreRoot(t *testing.T) {
	xdgOf := func(home string) string { return filepath.Join(home, ".local", "share", "agent-deck") }
	oldOf := func(home string) string { return filepath.Join(home, ".agent-deck") }
	for _, tc := range []struct {
		name  string
		setup func(t *testing.T, xdg, old string)
		want  func(home string) string
	}{
		{"new layout", func(t *testing.T, xdg, old string) {
			seedStore(t, xdg, "default", 2)
			// settings and deck-remote's own files stay in the old folder
			mustMkdir(t, old)
			mustWrite(t, filepath.Join(old, "config.toml"), "")
		}, xdgOf},
		{"old layout", func(t *testing.T, xdg, old string) { seedStore(t, old, "default", 2) }, oldOf},
		{"old layout, XDG folder without profiles", func(t *testing.T, xdg, old string) {
			seedStore(t, old, "default", 2)
			mustMkdir(t, filepath.Join(xdg, "hooks"))
		}, oldOf},
		{"old layout, pre-SQLite sessions.json", func(t *testing.T, xdg, old string) {
			mustMkdir(t, old)
			mustWrite(t, filepath.Join(old, "sessions.json"), `{"instances":[1]}`)
		}, oldOf},
		{"neither", func(t *testing.T, xdg, old string) {}, xdgOf},
		{"both populated, no marker", func(t *testing.T, xdg, old string) {
			seedStore(t, xdg, "default", 5)
			seedStore(t, old, "default", 1)
		}, oldOf},
		{"both populated, marker", func(t *testing.T, xdg, old string) {
			seedStore(t, xdg, "default", 1)
			seedStore(t, old, "default", 5)
			mustWrite(t, filepath.Join(xdg, "profiles", ".active-root"), "xdg\n")
		}, xdgOf},
		{"both, stray empty XDG", func(t *testing.T, xdg, old string) {
			seedStore(t, xdg, "default", 0)
			seedStore(t, old, "default", 3)
		}, oldOf},
		{"both, stray empty old", func(t *testing.T, xdg, old string) {
			seedStore(t, xdg, "default", 3)
			seedStore(t, old, "default", 0)
		}, xdgOf},
		{"both, XDG unreadable", func(t *testing.T, xdg, old string) {
			seedBroken(t, xdg)
			seedStore(t, old, "default", 2)
		}, oldOf},
		{"both, old unreadable", func(t *testing.T, xdg, old string) {
			seedStore(t, xdg, "default", 2)
			seedBroken(t, old)
		}, xdgOf},
		// agent-deck counts an unreadable store as populated, never as empty
		{"both, XDG empty, old unreadable", func(t *testing.T, xdg, old string) {
			seedStore(t, xdg, "default", 0)
			seedBroken(t, old)
		}, oldOf},
		{"both, old empty, XDG unreadable", func(t *testing.T, xdg, old string) {
			seedBroken(t, xdg)
			seedStore(t, old, "default", 0)
		}, xdgOf},
		{"rows are summed over all profiles", func(t *testing.T, xdg, old string) {
			seedStore(t, xdg, "default", 0)
			seedStore(t, xdg, "work", 2)
			seedStore(t, old, "default", 0)
		}, xdgOf},
	} {
		t.Run(tc.name, func(t *testing.T) {
			home := t.TempDir()
			tc.setup(t, xdgOf(home), oldOf(home))
			got := statuslineDBOf(t, newStatuslineStore(home), "default")
			if want := filepath.Join(tc.want(home), "profiles", "default", "state.db"); got != want {
				t.Errorf("reads %q, want %q", got, want)
			}
		})
	}
}

func TestStatuslineXDGDataHome(t *testing.T) {
	home, data := t.TempDir(), t.TempDir()
	st := newStatuslineStore(home)
	t.Setenv("XDG_DATA_HOME", "  "+data+" ")
	if got, want := statuslineDBOf(t, st, "work"), filepath.Join(data, "agent-deck", "profiles", "work", "state.db"); got != want {
		t.Errorf("absolute: reads %q, want %q", got, want)
	}
	t.Setenv("XDG_DATA_HOME", "relative/data")
	if got, want := statuslineDBOf(t, st, "work"), filepath.Join(home, ".local", "share", "agent-deck", "profiles", "work", "state.db"); got != want {
		t.Errorf("relative is ignored: reads %q, want %q", got, want)
	}
}

// The count that settles two populated roots is done once per process, but a
// later `agent-deck migrate-paths` (which writes the marker) is picked up.
func TestStatuslineStoreRootMemoAndMarker(t *testing.T) {
	home := t.TempDir()
	xdg, old := filepath.Join(home, ".local", "share", "agent-deck"), filepath.Join(home, ".agent-deck")
	seedStore(t, xdg, "default", 1)
	seedStore(t, old, "default", 1)
	st := newStatuslineStore(home)
	oldDB := filepath.Join(old, "profiles", "default", "state.db")
	if got := statuslineDBOf(t, st, "default"); got != oldDB {
		t.Fatalf("before: %q", got)
	}
	counted := st.execSqlite.Load()
	if got := statuslineDBOf(t, st, "default"); got != oldDB || st.execSqlite.Load() != counted {
		t.Errorf("recounted: %q execs %d -> %d", got, counted, st.execSqlite.Load())
	}
	mustWrite(t, filepath.Join(xdg, "profiles", ".active-root"), "xdg\n")
	if got, want := statuslineDBOf(t, st, "default"), filepath.Join(xdg, "profiles", "default", "state.db"); got != want {
		t.Errorf("after marker: %q, want %q", got, want)
	}
}

func TestStatuslineMissingStoreLoggedOncePerMinute(t *testing.T) {
	var buf bytes.Buffer
	log.SetOutput(&buf)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
	st := newStatuslineStore(t.TempDir())
	for range 3 {
		st.snapshot(context.Background(), "default")
		e := st.m["default"]
		e.at = time.Now().Add(-time.Minute)
		st.m["default"] = e
	}
	if n := strings.Count(buf.String(), "statusline: read default"); n != 1 {
		t.Errorf("logged %d times: %s", n, buf.String())
	}
}

// Codex session-id sidecars: agent-deck picks the folder that holds hooks/,
// XDG first, independently of where the profile stores are.
func TestCodexSidecarFollowsAgentDeckHooksDir(t *testing.T) {
	const newID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
	const oldID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
	for _, tc := range []struct {
		name            string
		xdg, old        bool
		want            string
		oldProfilesOnly bool
	}{
		{name: "new layout", xdg: true, want: newID},
		{name: "old layout", old: true, want: oldID},
		{name: "both", xdg: true, old: true, want: newID},
		{name: "profiles in old, hooks in XDG", xdg: true, oldProfilesOnly: true, want: newID},
		{name: "neither"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			home := t.TempDir()
			codexHome := filepath.Join(home, ".codex")
			writeRollout(t, codexHome, newID, newID)
			writeRollout(t, codexHome, oldID, oldID)
			sid := func(root, id string) {
				mustMkdir(t, filepath.Join(root, "hooks"))
				mustWrite(t, filepath.Join(root, "hooks", "deck-id.sid"), id+"\n")
			}
			if tc.xdg {
				sid(filepath.Join(home, ".local", "share", "agent-deck"), newID)
			}
			if tc.old {
				sid(filepath.Join(home, ".agent-deck"), oldID)
			}
			if tc.oldProfilesOnly {
				mustMkdir(t, filepath.Join(home, ".agent-deck", "profiles", "default"))
			}
			s := testServer(t, config{homeDir: home})
			res, err := s.resolveCodex(context.Background(), sessionInfo{ID: "deck-id", Tool: "codex"})
			if tc.want == "" {
				if err == nil {
					t.Fatalf("resolved %+v with no sidecar", res)
				}
				return
			}
			if err != nil || res.SessionID != tc.want || res.Source != "sidecar" {
				t.Fatalf("resolution = %+v err=%v, want %s", res, err, tc.want)
			}
		})
	}
}
