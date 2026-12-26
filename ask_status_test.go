package main

import (
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func askStatus(s *server, id, session string) (int, map[string]any) {
	w := httptest.NewRecorder()
	s.handleSendStatus(w, httptest.NewRequest("GET", "/api/rc/ask/status?requestId="+id+"&sessionId="+session, nil))
	var out map[string]any
	_ = json.Unmarshal(w.Body.Bytes(), &out)
	return w.Code, out
}

// agent-deck refused the message after the phone was told "sent", and the phone missed the event:
// it can still ask, without a send id, also after a restart.
func TestAskStatusWithoutASendID(t *testing.T) {
	bin, argvLog, state := fakeAdeckAskQueue(t)
	s := askTestServer(t, bin)
	s.hub.tap = s.phones.tap
	id := "req-0123456789abcdef"
	fail := filepath.Join(filepath.Dir(argvLog), "fail")
	if err := os.WriteFile(fail, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	askWithID(s, id, "ship it")
	failed := func() bool {
		code, ev := askStatus(s, id, "s1")
		msg, _ := ev["error"].(string)
		return code == 200 && ev["state"] == "failed" && strings.Contains(msg, "target not running")
	}
	waitFor(t, 5*time.Second, "the failure", failed)
	s.phones = &phoneLog{path: s.phones.path} // restart
	if !failed() {
		t.Fatal("forgotten in the restart")
	}
	if code, ev := askStatus(s, id, "s2"); code != 404 {
		t.Fatalf("another session's request: %d %v", code, ev)
	}
	if code, _ := askStatus(s, "req-never", "s1"); code != 404 {
		t.Fatalf("unknown request: %d", code)
	}

	// Handed over since: the answer is the queue's own, with the send id.
	if err := os.Remove(fail); err != nil {
		t.Fatal(err)
	}
	s.hub.tap = s.phones.tap
	askWithID(s, "req-0123456789abcde2", "again")
	waitFor(t, 5*time.Second, "the send id", func() bool {
		_, ev := askStatus(s, "req-0123456789abcde2", "s1")
		return ev["sendId"] != nil
	})
	if err := os.WriteFile(state, []byte("landed"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, ev := askStatus(s, "req-0123456789abcde2", "s1"); ev["state"] != "delivered" {
		t.Fatalf("not re-read from the queue: %v", ev)
	}
}

// A slash command has no send id at all; its result is kept the same way.
func TestAskStatusOfASlashCommand(t *testing.T) {
	s := askTestServer(t, "/bin/false")
	s.phones.tap(map[string]any{"type": "ask-state", "state": "sent", "requestId": "r1", "sessionId": "s1", "text": "/clear", "handover": true})
	if _, ev := askStatus(s, "r1", "s1"); ev["state"] != "sent" || ev["handover"] != true {
		t.Fatalf("still on its way: %v", ev)
	}
	s.phones.tap(map[string]any{"type": "slash-result", "requestId": "r1", "sessionId": "s1", "command": "/clear", "error": "no composer"})
	if _, ev := askStatus(s, "r1", "s1"); ev["state"] != "failed" || ev["error"] != "no composer" {
		t.Fatalf("%v", ev)
	}
}
