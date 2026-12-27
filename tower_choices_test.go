package main

import (
	"encoding/json"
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
	events  chan []byte
	do      func(body string) (int, map[string]any)
}

func newChoiceEnv(t *testing.T, payload string, exit int) choiceEnv {
	t.Helper()
	bin, argvLog := fakeAdeckSend(t, payload, exit)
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
	return choiceEnv{s: s, ov: ov, log: argvLog, events: events, do: do}
}

func (e choiceEnv) result(t *testing.T) map[string]any {
	t.Helper()
	select {
	case raw := <-e.events:
		var ev map[string]any
		if err := json.Unmarshal(raw[strings.Index(string(raw), "{"):strings.LastIndex(string(raw), "}")+1], &ev); err != nil {
			t.Fatalf("event %s: %v", raw, err)
		}
		return ev
	case <-time.After(5 * time.Second):
		t.Fatal("no tower-reply-result event")
		return nil
	}
}

func (e choiceEnv) sends() int {
	b, _ := os.ReadFile(e.log)
	return strings.Count(string(b), "session send")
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
	if !strings.Contains(w.Body.String(), `"choice_sends":{"sync":{"rev":"r1","reply":"git sync two","state":"sent"}}`) {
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

// Buttons come back only for agent-deck's own safe outcomes (notSentDeliveries, and a
// menu_open refused before typing) and for a refusal that names no delivery at all.
func TestTowerChoiceFailureReturnsOnlyWhenNothingLanded(t *testing.T) {
	for _, c := range []struct {
		delivery, msg, state string
		retry                int
	}{
		{"target_busy", "another send held it", "failed", 202},
		{"composer_blocked", "composer is occupied", "failed", 202},
		{"acceptance_refused", "unresolved submission", "failed", 202},
		{"menu_open", "input prompt unavailable; no keys typed", "failed", 202},
		{"", "session 'tower' is not running", "failed", 202},
		{"menu_open", "a permission dialog is open", "unknown", 409},
		{"send_failed", "failed to send message", "unknown", 409},
		{"line_too_long", "too long for one line", "unknown", 409},
		{"typed_not_submitted", "typed", "unknown", 409},
		{"no_evidence", "dropped", "unknown", 409},
		{"pane_gone", "pane gone", "unknown", 409},
		{"socket_write_failed", "do not resend", "unknown", 409},
		{"deferred_target_busy", "never reported for a send", "unknown", 409},
		{"a_state_of_tomorrow", "?", "unknown", 409},
	} {
		t.Run(c.delivery+"/"+c.state, func(t *testing.T) {
			payload, err := json.Marshal(map[string]any{"success": false, "delivery": c.delivery, "error": c.msg})
			if err != nil {
				t.Fatal(err)
			}
			e := newChoiceEnv(t, strings.ReplaceAll(string(payload), `\u0027`, "'"), 1)
			if code, out := e.do(tapTwo); code != 202 {
				t.Fatalf("tap: %d %v", code, out)
			}
			ev := e.result(t)
			if ev["error"] == nil || ev["choice"].(map[string]any)["state"] != c.state {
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
	stdin := e.log + ".stdin"
	script := "#!/bin/sh\ncat >>" + stdin + "\necho >>" + stdin + "\necho '{\"success\":true}'\n"
	if err := os.WriteFile(e.s.cfg.bin, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, body := range []string{tapTwo, `{"ask":"sync","text":"a typed one"}`} {
		if code, out := e.do(body); code != 202 {
			t.Fatalf("%s: %d %v", body, code, out)
		}
		e.result(t)
	}
	b, err := os.ReadFile(stdin)
	if err != nil {
		t.Fatal(err)
	}
	msgs := strings.Split(strings.TrimSpace(string(b)), "[deck-remote reply] ")[1:]
	if len(msgs) != 2 || !strings.Contains(msgs[0], "; ask revision r1; journal it") {
		t.Fatalf("tap lacks the revision: %q", msgs)
	}
	if strings.Contains(msgs[1], "revision") {
		t.Fatalf("a typed reply was not drawn from a revision: %q", msgs[1])
	}
}

func TestTowerChoiceQueueFullReleases(t *testing.T) {
	e := newChoiceEnv(t, `{"success":true,"delivery":"queued_socket"}`, 0)
	e.s.queue.mu.Lock()
	e.s.queue.q["tower:tower"] = make(chan func())
	e.s.queue.mu.Unlock()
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
	if _, _, free := e.s.reserveChoice("sync", "r1", "git sync two", nil); !free {
		t.Fatal("reserve")
	}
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
