package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

const heldWhy = `the key is not back yet`

// holdFeed is a feed with ask1 (the stub runner's ask) on hold; why "" leaves it free.
func holdFeed(why string) string {
	ask := map[string]any{"id": "ask1", "text": "run it", "choices_rev": "r1",
		"choices": []any{map[string]any{"reply": "yes", "label": "Yes"}}}
	if why != "" {
		ask["hold"], ask["hold_label"] = why, "until 13:25"
	}
	return jsonStr(map[string]any{"generated_at": "2026-12-24T12:00:00Z", "waiting": []any{}, "waiting_folded": []any{ask}})
}

// setFeed rewrites the feed with a later mtime, so the store reads it again.
func setFeed(t *testing.T, s *server, body string) {
	t.Helper()
	if err := os.WriteFile(s.tower.path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	feedStamp = feedStamp.Add(time.Second)
	if err := os.Chtimes(s.tower.path, feedStamp, feedStamp); err != nil {
		t.Fatal(err)
	}
}

var feedStamp = time.Now().Add(time.Hour)

func wantHeld(t *testing.T, w *httptest.ResponseRecorder) {
	t.Helper()
	var body map[string]any
	_ = json.Unmarshal(w.Body.Bytes(), &body)
	if w.Code != http.StatusConflict || body["code"] != "ask_held" || body["hold"] != heldWhy || body["hold_label"] != "until 13:25" {
		t.Fatalf("want a HOLD refusal, got %d %s", w.Code, w.Body.String())
	}
}

// must-fail: a held line does not start on one tap; must-pass: a free one does.
func TestHoldRunLine(t *testing.T) {
	s, st := runServer(t)
	tok := mintTok(t, s, "p", "act", "run:ro")
	run := func(holdOK string) *httptest.ResponseRecorder {
		return runReq(s, tok, "POST", "/api/rc/tower/run", jsonStr(map[string]any{"ask": "ask1", "item": 0, "sha256": shaRo, "hold_ok": holdOK}), s.handleTowerRun)
	}
	setFeed(t, s, holdFeed(heldWhy))
	wantHeld(t, run(""))
	wantHeld(t, run("an older reason")) // a changed hold asks again
	if st.count("run") != 0 {
		t.Fatal("a held line started")
	}
	if w := run(heldWhy); w.Code != http.StatusAccepted || st.count("run") != 1 {
		t.Fatalf("confirmed start: %d %s", w.Code, w.Body.String())
	}

	s, st = runServer(t)
	tok = mintTok(t, s, "p2", "act", "run:ro")
	setFeed(t, s, holdFeed(""))
	if w := run(""); w.Code != http.StatusAccepted || st.count("run") != 1 {
		t.Fatalf("a free line must start on one tap: %d %s", w.Code, w.Body.String())
	}
}

func TestHoldFeedUnreadableStartsNothing(t *testing.T) {
	s, st := runServer(t)
	tok := mintTok(t, s, "p", "act", "run:ro")
	setFeed(t, s, `{"waiting":[`)
	if w := postRun(s, tok, 0, shaRo); w.Code != http.StatusBadGateway || st.count("run") != 0 {
		t.Fatalf("unreadable feed: %d %s", w.Code, w.Body.String())
	}
}

func TestHoldChoiceReply(t *testing.T) {
	e := newChoiceEnv(t, `{"success":true,"delivery":"queued_socket"}`, 0)
	body := func(holdOK string) string {
		return jsonStr(map[string]any{"ask": "ask1", "text": "yes", "choice_rev": "r1", "hold_ok": holdOK})
	}
	setFeed(t, e.s, holdFeed(heldWhy))
	code, out := e.do(body(""))
	if code != http.StatusConflict || out["code"] != "ask_held" || out["hold"] != heldWhy {
		t.Fatalf("unconfirmed button: %d %v", code, out)
	}
	if len(e.s.choiceSends()) != 0 || e.sends() != 0 {
		t.Fatal("an unconfirmed tap on a held ask sent something or took the one send of this revision")
	}
	if code, out := e.do(body(heldWhy)); code != http.StatusAccepted {
		t.Fatalf("confirmed button: %d %v", code, out)
	}
	e.result(t)
	if e.sends() != 1 {
		t.Fatalf("sends = %d", e.sends())
	}
}

// must-pass: an ordinary button still goes with one tap. A typed reply is not a button: it
// behaves as before (the page already asks once).
func TestHoldLeavesTypedReplyAndFreeButton(t *testing.T) {
	for name, c := range map[string]struct{ feed, body string }{
		"typed on a held ask": {holdFeed(heldWhy), `{"ask":"ask1","text":"wait"}`},
		"button, no hold":     {holdFeed(""), `{"ask":"ask1","text":"yes","choice_rev":"r1"}`},
	} {
		t.Run(name, func(t *testing.T) {
			e := newChoiceEnv(t, `{"success":true,"delivery":"queued_socket"}`, 0)
			setFeed(t, e.s, c.feed)
			if code, out := e.do(c.body); code != http.StatusAccepted {
				t.Fatalf("%d %v", code, out)
			}
			e.result(t)
		})
	}
}

// Runner mode: neither the start nor a later run/retry goes on one tap; the refused start leaves
// the Face ID unspent, so the confirmed retry sends the same one. Skip and quit never wait.
func TestHoldRunner(t *testing.T) {
	e, st := runnerServer(t)
	tok := runnerTok(t, e)
	a := newSoftAuth(t)
	e.enrol(a, tok)
	assertion := e.runnerFaceID(a, tok)
	setFeed(t, e.s, holdFeed(heldWhy))
	start := func(holdOK string) *httptest.ResponseRecorder {
		return e.req("POST", "/api/rc/tower/runner/start", tok, map[string]any{"ask": "ask1", "rev": armRev, "assertion": assertion, "hold_ok": holdOK})
	}
	wantHeld(t, start(""))
	if n := len(st.runnerCalls()); n != 0 {
		t.Fatalf("a held runner started: %d calls", n)
	}
	expectCode(t, "confirmed start", start(heldWhy), 202, runnerElev)

	gate := func(decision, holdOK string) *httptest.ResponseRecorder {
		return e.gate(tok, map[string]any{"elevation": runnerElev, "nonce": runnerNonce, "decision": decision, "hold_ok": holdOK})
	}
	n := len(st.runnerCalls())
	wantHeld(t, gate("run", ""))
	wantHeld(t, gate("retry", ""))
	if len(st.runnerCalls()) != n {
		t.Fatal("a held step started")
	}
	expectCode(t, "confirmed run", gate("run", heldWhy), 200, `"ok":true`)
	for _, d := range []string{"skip", "quit"} {
		e.s.towerMu.Lock()
		e.s.towerLast = nil
		e.s.towerMu.Unlock()
		expectCode(t, d, gate(d, ""), 200, `"ok":true`)
	}
}

func TestElevationAsk(t *testing.T) {
	long := strings.Repeat("x", 120)
	for _, c := range []struct {
		el, ask string
		want    bool
	}{
		{"ask1:elev:0123abcd:20261224T120000Z.7", "ask1", true},
		{"ask10:elev:0123abcd:20261224T120000Z.7", "ask1", false},
		{"a_b_c:elev:0123abcd:20261224T120000Z.7", "a b/c", true},
		{long[:96] + ":elev:0123abcd:20261224T120000Z.7", long, true},
		{":elev:x", "", false},
	} {
		if got := elevationAsk(c.el, c.ask); got != c.want {
			t.Errorf("elevationAsk(%q, %q) = %v", c.el, c.ask, got)
		}
	}
}

func TestHoldOf(t *testing.T) {
	for _, v := range []any{nil, "", "  ", false} {
		if h := holdOf(map[string]any{"hold": v}); h.why != "" {
			t.Errorf("hold %#v reads as held", v)
		}
	}
	for _, v := range []any{"why", true, 1.0} {
		if h := holdOf(map[string]any{"hold": v}); h.why == "" {
			t.Errorf("hold %#v reads as free", v)
		}
	}
}

// The real tower_model.py hands on why an ask stands where it stands; an older tower_tui has
// none of it, and the model then carries empty values.
func TestTowerModelPassesReasonAndHold(t *testing.T) {
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("python3 not installed")
	}
	item := func(id string, extra map[string]any) map[string]any {
		m := map[string]any{"kind": "ask", "id": id, "key": "ask:" + id, "head": id, "attr": "", "folded": nil, "fold_ok": true,
			"confirm_ok": true, "status": "", "copy_text": "", "bangs": []string{}, "detail": "d", "items": []string{}, "tag": "", "meta": ""}
		for k, v := range extra {
			m[k] = v
		}
		return m
	}
	fixture := jsonStr(map[string]any{"model_sections": []any{[]any{"waiting", "WAITING", []any{
		item("new", map[string]any{"reason": "HOLD", "hold": "why (until 13:25)", "waits": []string{"a title"}}),
		item("old", nil),
	}, false}}})
	items := runTowerModelPy(t, fixture)["sections"].([]any)[0].(map[string]any)["items"].([]any)
	got, old := items[0].(map[string]any), items[1].(map[string]any)
	if got["reason"] != "HOLD" || got["hold"] != "why (until 13:25)" || len(got["waits"].([]any)) != 1 {
		t.Fatalf("fields lost: %v", got)
	}
	if old["reason"] != "" || old["hold"] != "" || len(old["waits"].([]any)) != 0 {
		t.Fatalf("an older tower reads as: %v", old)
	}
}
