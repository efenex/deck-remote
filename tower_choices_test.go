package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const choiceFixture = `{"generated_at":"2026-12-23T09:00:00Z","counts":{"waiting":1},
"waiting":[{"id":"sync","text":"how to sync?","choices_rev":"r1","choices":[{"reply":"git sync two","label":"Two folders","advice":true,"heavy":false},{"reply":"git sync one","heavy":false}]},
{"id":"plain","text":"no buttons here"}]}`

type choiceEnv struct {
	s       *server
	ov, log string
	deck    deckFake
	events  chan []byte
	do      func(body string) (int, map[string]any)
}

func newChoiceEnv(t *testing.T, payload string, exit int) choiceEnv {
	t.Helper()
	deck := newDeckFake(t)
	if exit != 0 {
		deck.put("refuse", payload)
	}
	bin, argvLog := deck.bin, filepath.Join(deck.dir, "argv")
	dir := t.TempDir()
	ov := filepath.Join(dir, "overview.json")
	if err := os.WriteFile(ov, []byte(choiceFixture), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("DECK_REMOTE_STATE_DIR", dir)
	s := testServer(t, config{bin: bin, token: "shared-secret", homeDir: dir, towerOverview: ov, towerOperator: "op@example.com", towerSession: "tower"})
	_, actRaw, _ := s.tokens.mint("phone-act", "act")
	events := s.hub.subscribe()
	t.Cleanup(func() { s.hub.unsubscribe(events) })
	do := func(body string) (int, map[string]any) {
		r := httptest.NewRequest("POST", "/api/rc/tower/reply", strings.NewReader(body))
		r.RemoteAddr = "127.0.0.1:50000"
		r.Header.Set("Authorization", "Bearer "+actRaw)
		r.Header.Set("Tailscale-User-Login", "op@example.com")
		w := httptest.NewRecorder()
		s.auth(s.authAct(http.HandlerFunc(s.handleTowerReply))).ServeHTTP(w, r)
		var out map[string]any
		_ = json.Unmarshal(w.Body.Bytes(), &out)
		return w.Code, out
	}
	return choiceEnv{s: s, ov: ov, log: argvLog, deck: deck, events: events, do: do}
}

// result is the next verdict; what an answer waits for is skipped.
func (e choiceEnv) result(t *testing.T) map[string]any {
	t.Helper()
	late := time.After(5 * time.Second)
	for {
		select {
		case raw := <-e.events:
			var ev map[string]any
			if err := json.Unmarshal(raw, &ev); err != nil {
				t.Fatalf("event %s: %v", raw, err)
			}
			if ev["type"] != "tower-reply-waiting" {
				return ev
			}
		case <-late:
			t.Fatal("no tower-reply-result event")
			return nil
		}
	}
}

// fillOutbox: as many answers wait as there is room for, and nobody hands them over.
func (s *server) fillOutbox() {
	s.towerMu.Lock()
	defer s.towerMu.Unlock()
	s.outbox = nil
	for i := range outboxMax {
		s.outbox = append(s.outbox, &outItem{ID: fmt.Sprint("full", i), State: typedWaiting, swapping: true})
	}
}

func (e choiceEnv) sends() int {
	b, _ := os.ReadFile(e.log)
	return strings.Count(string(b), "session send ")
}

// forgetDup drops the 10 s same-text window, so a test sees what the choice record
// itself refuses (a retry minutes later).
func (e choiceEnv) forgetDup() {
	e.s.towerMu.Lock()
	e.s.towerLast = nil
	e.s.towerMu.Unlock()
}

const tapTwo = `{"ask":"sync","text":"git sync two","choice_rev":"r1"}`

func TestTowerChoiceOneSendPerRevision(t *testing.T) {
	e := newChoiceEnv(t, `{"success":true,"delivery":"queued_socket"}`, 0)
	if code, out := e.do(tapTwo); code != 202 {
		t.Fatalf("tap: %d %v", code, out)
	}
	if ev := e.result(t); ev["error"] != nil || ev["choice"].(map[string]any)["state"] != "sent" {
		t.Fatalf("event %v", ev)
	}
	e.forgetDup()
	for _, body := range []string{tapTwo, `{"ask":"sync","text":"git sync one","choice_rev":"r1"}`} {
		if code, out := e.do(body); code != 409 || out["code"] != "already_sent" || out["choice"].(map[string]any)["reply"] != "git sync two" {
			t.Fatalf("second tap %s: %d %v", body, code, out)
		}
	}
	if e.sends() != 1 {
		t.Fatalf("sends = %d", e.sends())
	}
	w := httptest.NewRecorder()
	e.s.handleTower(w, httptest.NewRequest("GET", "/api/rc/tower", nil))
	if !strings.Contains(w.Body.String(), `"choice_sends":{"sync":{"rev":"r1","reply":"git sync two","state":"sent","t":`) {
		t.Fatalf("overview lacks the record: %s", w.Body.String())
	}
	// the text field stays for another answer or a question
	if code, out := e.do(`{"ask":"sync","text":"wait, what about three?"}`); code != 202 {
		t.Fatalf("typed reply after a tap: %d %v", code, out)
	}
	e.result(t)
}

func TestTowerChoiceRefusesClosedAndChanged(t *testing.T) {
	e := newChoiceEnv(t, `{"success":true,"delivery":"queued_socket"}`, 0)
	for name, c := range map[string]struct {
		body, code string
		status     int
	}{
		"closed":            {`{"ask":"gone","text":"git sync two","choice_rev":"r1"}`, "ask_closed", 404},
		"old revision":      {`{"ask":"sync","text":"git sync two","choice_rev":"r0"}`, "ask_changed", 409},
		"not offered":       {`{"ask":"sync","text":"git sync three","choice_rev":"r1"}`, "ask_changed", 409},
		"choices withdrawn": {`{"ask":"plain","text":"yes","choice_rev":"r1"}`, "ask_changed", 409},
	} {
		if code, out := e.do(c.body); code != c.status || out["code"] != c.code {
			t.Errorf("%s: %d %v", name, code, out)
		}
	}
	if e.sends() != 0 {
		t.Fatalf("sends = %d", e.sends())
	}
}

// The buttons come back only when nothing was typed. What may have been typed locks them.
func TestTowerChoiceFailureReturnsOnlyWhenNothingLanded(t *testing.T) {
	old := time.Now().Add(-outProofFor - time.Minute).UTC().Format(time.RFC3339Nano)
	for name, c := range map[string]struct {
		status, state string
		retry         int
	}{
		"taken out on griffin":      {`"state":"cancelled"`, "failed", 202},
		"the typing process died":   {`"state":"typed","settled":true,"verdict":"unknown","sent_at":"` + old + `"`, "unknown", 409},
		"typed, no word from tower": {`"state":"typed","verdict":"unknown","sent_at":"` + old + `"`, "unknown", 409},
		"confirmed, never read":     {`"state":"submitted","settled":true,"verdict":"delivered","sent_at":"` + old + `"`, "sent", 409},
	} {
		t.Run(name, func(t *testing.T) {
			e := newChoiceEnv(t, "", 0)
			e.deck.put("state", c.status)
			if code, out := e.do(tapTwo); code != 202 {
				t.Fatalf("tap: %d %v", code, out)
			}
			ev := e.result(t)
			if (ev["error"] == nil) != (c.state == "sent") || ev["choice"].(map[string]any)["state"] != c.state {
				t.Fatalf("event %v", ev)
			}
			e.forgetDup()
			if code, out := e.do(`{"ask":"sync","text":"git sync one","choice_rev":"r1"}`); code != c.retry {
				t.Fatalf("other answer: %d %v", code, out)
			}
			if c.retry == 202 {
				e.result(t)
			}
		})
	}
}

// L1: tower can tell that the ask was reworded while the tap waited for it.
func TestTowerChoiceMessageNamesTheRevision(t *testing.T) {
	e := newChoiceEnv(t, `{"success":true,"delivery":"queued_socket"}`, 0)
	for _, body := range []string{tapTwo, `{"ask":"sync","text":"a typed one"}`} {
		if code, out := e.do(body); code != 202 {
			t.Fatalf("%s: %d %v", body, code, out)
		}
		e.result(t)
	}
	msgs := strings.Split(strings.TrimSpace(e.deck.get("in")), "[deck-remote reply] ")[1:]
	if len(msgs) != 2 || !strings.Contains(msgs[0], "; ask revision r1; journal it") {
		t.Fatalf("tap lacks the revision: %q", msgs)
	}
	if strings.Contains(msgs[1], "revision") {
		t.Fatalf("a typed reply was not drawn from a revision: %q", msgs[1])
	}
}

func TestTowerChoiceQueueFullReleases(t *testing.T) {
	e := newChoiceEnv(t, `{"success":true,"delivery":"queued_socket"}`, 0)
	e.s.fillOutbox()
	for i := 0; i < 2; i++ {
		if code, out := e.do(tapTwo); code != 503 {
			t.Fatalf("try %d: %d %v", i, code, out)
		}
	}
	if n := len(e.s.choiceSends()); n != 0 {
		t.Fatalf("reservation kept: %d", n)
	}
}

// The real tower_model.py: an ask with `!` items (whose run offers it walks) keeps its choices.
func TestTowerModelPassesChoicesThrough(t *testing.T) {
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("python3 not installed")
	}
	item := func(id string) map[string]any {
		return map[string]any{"kind": "ask", "id": id, "key": "ask:" + id, "head": id, "attr": "", "folded": nil, "fold_ok": true,
			"confirm_ok": true, "status": "", "copy_text": "", "bangs": []string{}, "detail": "d", "items": []string{"! ls"}, "tag": "", "meta": ""}
	}
	fixture, err := json.Marshal(map[string]any{
		"model_sections": []any{[]any{"waiting", "WAITING", []any{item("sync"), item("plain")}, false}},
		"waiting":        []any{map[string]any{"id": "sync", "choices_rev": "r1", "choices": []any{map[string]any{"reply": "yes", "heavy": false}}}, map[string]any{"id": "plain"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	items := runTowerModelPy(t, string(fixture))["sections"].([]any)[0].(map[string]any)["items"].([]any)
	got := items[0].(map[string]any)
	if got["choices_rev"] != "r1" || len(got["choices"].([]any)) != 1 || !choiceLight(got, "yes") { // with the mark: the list draws from here
		t.Fatalf("choices lost: %v", got)
	}
	if plain := items[1].(map[string]any); plain["choices"] != nil || plain["choices_rev"] != nil {
		t.Fatalf("plain ask changed: %v", plain)
	}
}

func TestTowerChoiceSurvivesRestart(t *testing.T) {
	e := newChoiceEnv(t, `{"success":true,"delivery":"queued_socket"}`, 0)
	if _, _, free := e.s.reserveChoice("sync", "r1", "git sync two", true, nil); !free {
		t.Fatal("reserve")
	}
	e.s.keepChoices()
	e.s.towerMu.Lock()
	e.s.choices = nil // a new process
	e.s.towerMu.Unlock()
	if c := e.s.choiceSends()["sync"]; c.State != choiceUnknown {
		t.Fatalf("record after restart: %+v", c)
	}
	if code, out := e.do(tapTwo); code != 409 || out["code"] != "already_sent" || e.sends() != 0 {
		t.Fatalf("tap after restart: %d %v", code, out)
	}
}
