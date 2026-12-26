package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func isUnknown(t *testing.T, w *httptest.ResponseRecorder) bool {
	t.Helper()
	var out struct {
		Error   string `json:"error"`
		Unknown bool   `json:"unknown"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil || out.Error == "" {
		t.Fatalf("no error in the server's own JSON: %d %s", w.Code, w.Body.String())
	}
	return out.Unknown
}

// Only a runner that may have started the line is "unknown"; a refusal and a usage error are not.
func TestUnknownOnlyWhenTheRunMayHaveStarted(t *testing.T) {
	for _, c := range []struct {
		rc      int
		out     string
		unknown bool
	}{{-1, "signal: killed", true}, {1, "Traceback", true}, {2, `{"error":"usage"}`, false}, {3, `{"refused":"already-running"}`, false}} {
		s, st := runServer(t)
		st.runRC, st.runOut = c.rc, c.out
		if w := postRun(s, mintTok(t, s, "phone", "act", "run:ro"), 0, shaRo); isUnknown(t, w) != c.unknown {
			t.Errorf("rc=%d: want unknown=%v: %s", c.rc, c.unknown, w.Body.String())
		}
	}
}

func askWithID(s *server, id, text string) (*httptest.ResponseRecorder, map[string]any) {
	b, _ := json.Marshal(map[string]string{"sessionId": "s1", "text": text, "requestId": id})
	w := httptest.NewRecorder()
	s.handleAsk(w, httptest.NewRequest(http.MethodPost, "/api/rc/ask", strings.NewReader(string(b))))
	var out map[string]any
	_ = json.Unmarshal(w.Body.Bytes(), &out)
	return w, out
}

// The phone that got no answer asks again with the same id: one message, and the answer says what
// became of it, also after a restart.
func TestSameChatRequestSendsOnce(t *testing.T) {
	bin, argvLog, _ := fakeAdeckAskQueue(t)
	s := askTestServer(t, bin)
	s.hub.tap = s.phones.tap
	id := "req-0123456789abcdef"
	if w, out := askWithID(s, id, "ship it"); w.Code != 202 || out["requestId"] != id {
		t.Fatalf("%d %v", w.Code, out)
	}
	waitFor(t, 5*time.Second, "the send", func() bool {
		s.phones.mu.Lock()
		defer s.phones.mu.Unlock()
		return s.phones.asks[id].state["sendId"] != nil
	})
	if w, out := askWithID(s, id, "ship it"); w.Code != 202 || out["repeat"] != true || out["state"] != "queued" || out["sendId"] == nil {
		t.Fatalf("repeat: %d %v", w.Code, out)
	}
	if w, _ := askWithID(s, id, "something else"); w.Code != 409 {
		t.Fatalf("another text under the same id: %d", w.Code)
	}
	s.phones = &phoneLog{path: s.phones.path} // restart
	if w, out := askWithID(s, id, "ship it"); w.Code != 202 || out["repeat"] != true || out["state"] != "queued" {
		t.Fatalf("repeat after a restart: %d %v", w.Code, out)
	}
	if n := len(sendLines(t, argvLog)); n != 1 {
		t.Fatalf("sent %d times", n)
	}
}

// deck-remote stopped between "accepted" and agent-deck: nobody knows, and it says so.
func TestChatLostInARestartIsUnconfirmed(t *testing.T) {
	bin, _, _ := fakeAdeckAskQueue(t)
	s := askTestServer(t, bin)
	id := "req-0123456789abcdef"
	s.phones.tap(map[string]any{"type": "ask-state", "state": "sent", "requestId": id, "sessionId": "s1", "text": "ship it", "handover": true})
	s.phones = &phoneLog{path: s.phones.path}
	if _, out := askWithID(s, id, "ship it"); out["state"] != "unconfirmed" {
		t.Fatalf("%v", out)
	}
}

// An error agent-deck reports is certain; a killed or unreadable run is not.
func TestChatFailureUnknownOnlyWithoutAReport(t *testing.T) {
	for script, want := range map[string]string{
		`echo '{"success":false,"error":"target not running"}'; exit 1`: "failed",
		`exit 137`: "unconfirmed",
	} {
		dir := t.TempDir()
		bin := filepath.Join(dir, "agent-deck")
		body := "#!/bin/sh\ncase \"$*\" in\n*\"list --json\"*) echo '[{\"id\":\"s1\",\"title\":\"s1\",\"tool\":\"claude\",\"status\":\"running\"}]'; exit 0;;\n*--help*) exit 0;;\n*\"session send\"*) " + script + ";;\nesac\nexit 0\n"
		if err := os.WriteFile(bin, []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
		s := askTestServer(t, bin)
		events := s.hub.subscribe()
		askWithID(s, "req-0123456789abcdef", "ship it")
		deadline := time.After(5 * time.Second)
		for got := ""; got != want; {
			select {
			case b := <-events:
				var ev map[string]any
				_ = json.Unmarshal(b, &ev)
				if st, _ := ev["state"].(string); st != "" && st != "sent" {
					if got = st; got != want {
						t.Fatalf("%s: state %q, want %q", script, got, want)
					}
				}
			case <-deadline:
				t.Fatalf("%s: no verdict", script)
			}
		}
	}
}

func TestSendUnknown(t *testing.T) {
	if sendUnknown(errors.New("composer contains a draft")) || !sendUnknown(&maybeTypedError{context.DeadlineExceeded}) {
		t.Fatal("before the first key is certain, after it is not")
	}
}

// The phone stops waiting before Codex took the message: the outcome still comes, as an event.
func TestCodexOutcomeAfterThePhoneLeft(t *testing.T) {
	bin := filepath.Join(t.TempDir(), "agent-deck")
	if err := os.WriteFile(bin, []byte("#!/bin/sh\nsleep 0.2\nexit 1\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	s := askTestServer(t, bin)
	events := s.hub.subscribe()
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	w := httptest.NewRecorder()
	se := sessionInfo{ID: "s1", Tool: "codex"}
	s.handleCodexAsk(w, httptest.NewRequest("POST", "/api/rc/ask", nil).WithContext(ctx), se, askRequest{SessionID: "s1", Text: "go"}, "req-0123456789abcdef", false)
	if !isUnknown(t, w) {
		t.Fatalf("%d %s", w.Code, w.Body.String())
	}
	for deadline := time.After(10 * time.Second); ; {
		select {
		case b := <-events:
			if strings.Contains(string(b), "req-0123456789abcdef") {
				if !strings.Contains(string(b), `"state":"failed"`) {
					t.Fatalf("%s", b)
				}
				return
			}
		case <-deadline:
			t.Fatal("no outcome")
		}
	}
}
