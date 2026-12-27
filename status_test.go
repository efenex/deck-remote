package main

import (
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// "This session is gone" on the phone rests on this answer alone: only a list that was made after the
// question may say it, and a list that failed is no such list.
func TestStatusSaysGoneOnlyFromANewList(t *testing.T) {
	dir := t.TempDir()
	bin := filepath.Join(dir, "agent-deck")
	// -p <profile> list --json; the file names what each profile has
	script := `#!/bin/sh
[ -e ` + dir + `/broken ] && { echo 'Error: database is locked' >&2; exit 1; }
p=default; [ "$1" = -p ] && p=$2
case "$*" in *list*) [ -e ` + dir + `/$p ] && cat ` + dir + `/$p || echo '[]';; *) echo '[]';; esac
`
	if err := os.WriteFile(bin, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	put := func(name, body string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	put("default", `[{"id":"new","title":"rang","tool":"shell","status":"waiting"}]`)
	s := testServer(t, config{bin: bin, token: "tok", homeDir: dir})
	// what the server read before the session was made
	s.lists.m["default"] = listCacheEntry{sessions: []sessionInfo{{ID: "old"}}, at: time.Now()}
	ask := func(query string) (int, map[string]any) {
		t.Helper()
		w := httptest.NewRecorder()
		s.handleStatus(w, httptest.NewRequest("GET", "/api/rc/status?"+query, nil))
		var out map[string]any
		if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
			t.Fatalf("%s: %v %s", query, err, w.Body)
		}
		return w.Code, out
	}

	code, out := ask("id=new")
	row, _ := out["session"].(map[string]any)
	if code != 200 || out["profile"] != "default" || row["id"] != "new" || row["attentionState"] == nil {
		t.Fatalf("a session newer than the list: %d %v", code, out)
	}
	// the phone looks at another profile than the one that the watcher rings for
	if code, out = ask("id=new&profile=work"); code != 200 || out["profile"] != "default" {
		t.Fatalf("a session of the server's own profile: %d %v", code, out)
	}
	put("work", `[{"id":"w1","title":"w","tool":"shell"}]`)
	delete(s.lists.m, "work")
	if code, out = ask("id=w1&profile=work"); code != 200 || out["profile"] != "work" {
		t.Fatalf("a session of the asked profile: %d %v", code, out)
	}
	if code, out = ask("id=nobody"); code != 404 || out["gone"] != true {
		t.Fatalf("not in a new list: %d %v", code, out)
	}
	put("broken", "")
	for _, q := range []string{"id=nobody", "id=nobody&profile=work"} {
		if code, out = ask(q); code != 502 || out["gone"] != nil {
			t.Fatalf("%s with a list that fails: %d %v", q, code, out)
		}
	}
}
