package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type towerRead struct {
	Typed []struct{ ID, Client, Ask, Text, State, Error string } `json:"typed_sends"`
}

func (e choiceEnv) read(t *testing.T, caps ...string) (towerRead, string) {
	t.Helper()
	tok := mintTok(t, e.s, "reader", caps...)
	r := httptest.NewRequest("GET", "/api/rc/tower", nil)
	r.Header.Set("Authorization", "Bearer "+tok)
	w := httptest.NewRecorder()
	e.s.auth(http.HandlerFunc(e.s.handleTower)).ServeHTTP(w, r)
	var out towerRead
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	return out, w.Body.String()
}

// withPush gives the server an inbox; a push goes nowhere, there is no subscription.
func (e choiceEnv) withPush(t *testing.T) *pushManager {
	t.Helper()
	pm, err := newPushManager(t.TempDir(), "")
	if err != nil {
		t.Fatal(err)
	}
	e.s.push = pm
	return pm
}

func inboxOf(t *testing.T, pm *pushManager, want int) []notification {
	t.Helper()
	for range 100 {
		if len(pm.listNotifs(10, "")) >= want {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	return pm.listNotifs(10, "")
}

const typedAnswer = `{"ask":"plain","text":"a long typed answer","client_id":"c1"}`

func TestTypedAnswerKeepsItsState(t *testing.T) {
	for name, c := range map[string]struct {
		payload string
		exit    int
		state   string
	}{
		"delivered": {`{"success":true,"delivery":"queued_socket"}`, 0, "sent"},
		"failed":    {`{"success":false,"error":"target busy","code":"DEFER_TIMEOUT"}`, 1, "failed"},
		"unknown":   {`{"success":false,"error":"typed, not submitted","delivery":"typed_not_submitted"}`, 1, "unknown"},
	} {
		t.Run(name, func(t *testing.T) {
			e := newChoiceEnv(t, c.payload, c.exit)
			pm := e.withPush(t)
			if code, out := e.do(typedAnswer); code != 202 {
				t.Fatalf("HTTP %d %v", code, out)
			}
			if ev := e.result(t); ev["state"] != c.state || strings.Contains(jsonStr(ev), "typed answer") {
				t.Fatalf("event %v", ev)
			}
			got, _ := e.read(t, "act")
			if len(got.Typed) != 1 || got.Typed[0].State != c.state || got.Typed[0].Text != "a long typed answer" || got.Typed[0].Client != "c1" {
				t.Fatalf("records %+v", got.Typed)
			}
			// A read-only device sees that there is one, not what it says.
			got, raw := e.read(t)
			if len(got.Typed) != 1 || got.Typed[0].State != c.state || strings.Contains(raw, "typed answer") {
				t.Fatalf("read-only: %+v", got.Typed)
			}
			want := 1
			if c.state == "sent" {
				want = 0
			}
			notes := inboxOf(t, pm, want)
			if len(notes) != want || want == 1 && (notes[0].Kind != "tower" || strings.Contains(notes[0].Body, "typed answer")) {
				t.Fatalf("notices %+v", notes)
			}
		})
	}
}

// The phone did not hear the first answer and asks again: one send, and its present state.
func TestTypedAnswerRepeatIsNotSentTwice(t *testing.T) {
	e := newChoiceEnv(t, `{"success":true,"delivery":"queued_socket"}`, 0)
	if code, _ := e.do(typedAnswer); code != 202 {
		t.Fatal(code)
	}
	e.result(t)
	e.forgetDup()
	code, out := e.do(typedAnswer)
	if code != 200 || out["repeat"] != true || out["state"] != "sent" || e.sends() != 1 {
		t.Fatalf("HTTP %d %v, %d sends", code, out, e.sends())
	}
	// The same words as a new answer are a new answer.
	if code, _ := e.do(strings.Replace(typedAnswer, "c1", "c2", 1)); code != 202 {
		t.Fatal(code)
	}
	e.result(t)
	if e.sends() != 2 {
		t.Fatalf("%d sends", e.sends())
	}
}

func TestTowerAnswersOverARestart(t *testing.T) {
	e := newChoiceEnv(t, `{"success":true}`, 0)
	dir := os.Getenv("DECK_REMOTE_STATE_DIR")
	mustWrite(t, filepath.Join(dir, "deck-remote-tower-replies.json"), jsonStr([]map[string]any{
		{"id": "a", "ask": "plain", "text": "not handed over", "state": "waiting", "at": time.Now().UnixMilli()},
		{"id": "b", "ask": "sync", "text": "handed over", "state": "waiting", "started": true, "at": time.Now().UnixMilli()},
		{"id": "c", "ask": "done", "text": "arrived", "state": "sent", "at": time.Now().UnixMilli()},
	}))
	mustWrite(t, filepath.Join(dir, "deck-remote-tower-choices.json"), `{"sync":{"rev":"r1","reply":"git sync two","state":"sending"}}`)
	pm := e.withPush(t)
	e.s.resumeTowerSends()
	states := map[string]string{}
	got, _ := e.read(t, "act")
	for _, r := range got.Typed {
		states[r.Text] = r.State
	}
	if states["not handed over"] != "failed" || states["handed over"] != "unknown" || states["arrived"] != "sent" {
		t.Fatalf("states %v", states)
	}
	if n := inboxOf(t, pm, 3); len(n) != 3 {
		t.Fatalf("notices %+v", n)
	}
	// The next start has nothing new to say.
	e.s.typed, e.s.choices = nil, nil
	e.s.resumeTowerSends()
	if n := pm.listNotifs(10, ""); len(n) != 3 {
		t.Fatalf("notices again: %d", len(n))
	}
}

func TestTypedAnswerIsStoredBeforeItIsSent(t *testing.T) {
	e := newChoiceEnv(t, `{"success":true}`, 0)
	e.read(t, "act") // the token store and the record are loaded; now the disk refuses
	if err := os.Mkdir(e.s.typedPath()+".tmp", 0o700); err != nil {
		t.Fatal(err)
	}
	if code, out := e.do(typedAnswer); code < 500 || !strings.Contains(jsonStr(out), "nothing was sent") {
		t.Fatalf("HTTP %d %v", code, out)
	}
	if e.sends() != 0 {
		t.Fatal("sent an answer that is not on disk")
	}
}
