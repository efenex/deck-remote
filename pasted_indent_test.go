package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// The first line of pasted code keeps its indentation, whichever way the message reaches the thread.
func TestPastedFirstLineKeepsItsIndentation(t *testing.T) {
	code := "    if ok {\n        go()\n    }"
	for name, c := range map[string]struct{ in, want string }{
		"only a paste":              {"\n\n" + pasted("0a1b", code) + "\n", code},
		"blank lines before it go":  {pasted("0a1b", "\n  \n"+code+"\n\n"), code},
		"tab":                       {pasted("0a1b", "\tone\ntwo"), "\tone\ntwo"},
		"windows lines":             {pasted("0a1b", "\r\n  one\r\n"), "  one"},
		"typed first":               {"look:\n" + pasted("0a1b", code), "look:\n" + code},
		"typed text without paste":  {"  \n   typed  \n", "typed"},
		"nothing but blanks pasted": {pasted("0a1b", "  \n\t\n"), ""},
	} {
		raw, _ := json.Marshal(c.in)
		if got := humanText(raw); got != c.want {
			t.Errorf("history, %s: %q, want %q", name, got, c.want)
		}
	}
	// a message of another session, by its origin only
	if _, _, got, ok := recallPeer(recallRow{Origin: "peer:abc-1", Body: pasted("0a1b", code)}); !ok || got != code {
		t.Errorf("recall: %q %v, want %q", got, ok, code)
	}
}

type brokenWriter struct {
	head http.Header
	left int // bytes that still go through
}

func (w *brokenWriter) Header() http.Header { return w.head }
func (w *brokenWriter) WriteHeader(int)     {}
func (w *brokenWriter) Write(b []byte) (int, error) {
	if w.left < len(b) {
		n := w.left
		w.left = 0
		return n, errors.New("the line is gone")
	}
	w.left -= len(b)
	return len(b), nil
}

// An answer that did not get out leaves one line in the log, and that line has nothing of the answer.
func TestUnwrittenAnswersAreLogged(t *testing.T) {
	var out bytes.Buffer
	was := log.Writer()
	log.SetOutput(&out)
	t.Cleanup(func() { log.SetOutput(was) })
	lines := func(run func()) []string {
		out.Reset()
		run()
		return strings.Split(strings.TrimSpace(out.String()), "\n")
	}
	s, _, _ := towerActServer(t)
	get := func(path string) *http.Request {
		r := httptest.NewRequest("GET", path, nil)
		r.Header.Set("Accept-Encoding", "gzip")
		r.Header.Set("Authorization", "Bearer shared-secret")
		return r
	}
	for name, c := range map[string]struct {
		want string
		run  func(w http.ResponseWriter)
	}{
		"gzip, at the end": {"/api/rc/tower", func(w http.ResponseWriter) { writeTowerJSON(w, get("/api/rc/tower"), []byte(`{"secret":1}`)) }},
		"gzip, in the middle": {"/api/rc/tower", func(w http.ResponseWriter) {
			part := make([]byte, 1<<20)
			for i := range part {
				part[i] = byte(i * i >> 3)
			}
			writeTowerJSON(w, get("/api/rc/tower"), part, part)
		}},
		"tower whoami":  {"/api/rc/tower/whoami", func(w http.ResponseWriter) { s.handleTowerWhoami(w, get("/api/rc/tower/whoami")) }},
		"device whoami": {"/api/rc/devices/whoami", func(w http.ResponseWriter) { s.handleWhoami(w, get("/api/rc/devices/whoami")) }},
	} {
		got := lines(func() { c.run(&brokenWriter{head: http.Header{}, left: 5}) })
		if len(got) != 1 || !strings.Contains(got[0], c.want) || !strings.Contains(got[0], "the line is gone") {
			t.Errorf("%s: log %q, want one line with %s and the error", name, got, c.want)
		}
		if strings.Contains(strings.Join(got, ""), "secret") {
			t.Errorf("%s: the log has a part of the answer: %q", name, got)
		}
		if got := lines(func() { c.run(httptest.NewRecorder()) }); len(got) != 1 || got[0] != "" {
			t.Errorf("%s: an answer that got out is logged: %q", name, got)
		}
	}
}
