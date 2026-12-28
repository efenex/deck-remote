package main

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// The input row and stop of a script file (tower_runner_input.go). The value is made up.
const typed = "Zq7-Made.Up_0123456789ab"

func inputBody(patch map[string]any) map[string]any {
	b := map[string]any{"elevation": runnerElev, "run": "ask1:0:bbbbbbbb:r50b7656d", "ticket": strings.Repeat("ab", 16), "text": typed}
	for k, v := range patch {
		if v == nil {
			delete(b, k)
		} else {
			b[k] = v
		}
	}
	return b
}

// inputRig: tower answers rc/out and keeps what came on its standard input.
func inputRig(t *testing.T, rc *int, out *string) (*fileRig, *[]string) {
	fr := newFileRig(t)
	var got []string
	was := fr.s.towerExec
	fr.s.towerExec = func(ctx context.Context, argv []string) (int, string) {
		if argv[3] == "runner" && (argv[4] == "input" || argv[4] == "stop") {
			in, _ := ctx.Value(towerStdin{}).([]byte)
			got = append(got, strings.Join(argv[4:], " ")+" <"+string(in))
			return *rc, *out
		}
		return was(ctx, argv)
	}
	return fr, &got
}

func TestRunnerInputGoesOnlyThroughStandardInput(t *testing.T) {
	rc, out := 0, `{"ok": true}`+"\n"
	fr, got := inputRig(t, &rc, &out)
	w := fr.req("POST", "/api/rc/tower/runner/input", fr.tok, inputBody(nil))
	expectCode(t, "input", w, 200, `"ok":true`)
	dt, _ := fr.s.tokens.find(fr.tok)
	want := "input --elevation " + runnerElev + " --device " + dt.ID + " --run ask1:0:bbbbbbbb:r50b7656d --ticket " + strings.Repeat("ab", 16) + " <" + typed
	if len(*got) != 1 || (*got)[0] != want {
		t.Fatalf("got %q\nwant %q", *got, want)
	}
	// an answer of tower that would hold the text, a crash of it, and refusals: the text is in no reply and no file
	for _, c := range []struct {
		rc   int
		out  string
		code int
		want string
	}{
		{3, `{"refused": "input-moved"}`, 409, "input-moved"}, {3, `{"refused": "input-wait"}`, 409, "input-wait"}, {3, `{"refused": "wrong-device"}`, 403, "wrong-device"},
		{3, `{"refused": "` + typed + `"}`, 502, "unknown"}, {1, "Traceback " + typed, 502, "unknown"}, {0, typed, 502, "unknown"}, {-1, typed, 502, "unknown"},
	} {
		rc, out = c.rc, c.out
		w := fr.req("POST", "/api/rc/tower/runner/input", fr.tok, inputBody(nil))
		expectCode(t, c.out, w, c.code, c.want)
		if strings.Contains(w.Body.String(), typed[:8]) {
			t.Errorf("the reply holds it: %s", w.Body)
		}
	}
	for what, b := range map[string]map[string]any{"no ticket": {"ticket": ""}, "odd ticket": {"ticket": typed}, "no run": {"run": ""}, "odd run": {"run": "-x " + typed}, "no approval": {"elevation": typed + " "},
		"no text": {"text": nil}, "text no text": {"text": 7}, "too long": {"text": strings.Repeat(typed, 50)}, "two lines": {"text": typed + "\n"}, "control": {"text": typed + "\x03"}} {
		n := len(*got)
		w := fr.req("POST", "/api/rc/tower/runner/input", fr.tok, inputBody(b))
		if w.Code != 400 || strings.Contains(w.Body.String(), typed[:8]) || len(*got) != n {
			t.Errorf("%s: %d %s, %d calls", what, w.Code, w.Body, len(*got)-n)
		}
	}
	_ = filepath.Walk(fr.s.cfg.homeDir, func(p string, i os.FileInfo, err error) error {
		if err == nil && i.Mode().IsRegular() {
			if b, _ := os.ReadFile(p); strings.Contains(string(b), typed[:8]) {
				t.Errorf("%s holds it", p)
			}
		}
		return nil
	})
	if lines := fr.logLines("runner/input"); len(lines) < 10 || lines[0]["run"] == nil || lines[0]["allowed"] != true || lines[1]["allowed"] != false {
		t.Errorf("the log: %v", lines)
	}
}

func TestRunnerInputNeedsTheRunRight(t *testing.T) {
	rc, out := 0, `{"ok": true}`
	fr, got := inputRig(t, &rc, &out)
	for _, path := range []string{"input", "stop"} {
		for what, tok := range map[string]string{"reads only": mintTok(t, fr.s, "ro", "act", "run:ro"), "no such phone": "nobody"} {
			if w := fr.req("POST", "/api/rc/tower/runner/"+path, tok, inputBody(nil)); w.Code != 403 && w.Code != 401 {
				t.Errorf("%s, %s: %d %s", path, what, w.Code, w.Body)
			}
		}
	}
	revoked := mintTok(t, fr.s, "old", "act", "run:mut")
	if _, err := fr.s.tokens.revoke("old"); err != nil {
		t.Fatal(err)
	}
	if w := fr.req("POST", "/api/rc/tower/runner/input", revoked, inputBody(nil)); w.Code != 401 {
		t.Errorf("revoked: %d", w.Code)
	}
	if len(*got) != 0 {
		t.Fatalf("tower was called: %q", *got)
	}
}

func TestRunnerStop(t *testing.T) {
	rc, out := 0, `{"ok": true}`
	fr, got := inputRig(t, &rc, &out)
	body := map[string]any{"elevation": runnerElev, "run": "ask1:0:bbbbbbbb:r50b7656d"}
	expectCode(t, "stop", fr.req("POST", "/api/rc/tower/runner/stop", fr.tok, body), 200, `"ok":true`)
	dt, _ := fr.s.tokens.find(fr.tok)
	if want := "stop --elevation " + runnerElev + " --device " + dt.ID + " --run ask1:0:bbbbbbbb:r50b7656d <"; (*got)[0] != want {
		t.Fatalf("got %q", *got)
	}
	// a second stop: tower says when the first one came, and only a number passes
	out = `{"ok": true, "first": 1798402500}`
	expectCode(t, "again", fr.req("POST", "/api/rc/tower/runner/stop", fr.tok, body), 200, `"first":1798402500`)
	out = `{"ok": true, "first": "` + typed + `"}`
	if w := fr.req("POST", "/api/rc/tower/runner/stop", fr.tok, body); w.Code != 200 || strings.Contains(w.Body.String(), "first") {
		t.Fatalf("odd first: %d %s", w.Code, w.Body)
	}
	rc, out = 3, `{"refused": "input-ended"}`
	expectCode(t, "ended", fr.req("POST", "/api/rc/tower/runner/stop", fr.tok, body), 409, "input-ended")
}

// The app shows the row only when this server itself says that it has the route: tower's answer alone does not say so.
func TestGatePollSaysThatThisServerTakesInput(t *testing.T) {
	fr := newFileRig(t)
	fr.st.mu.Lock()
	fr.st.out, fr.st.rc = map[string]string{"gate": `{"pending":false,"running":{"step":0,"id":"ask1:0:x","input":{"ticket":"t","text":"Code:","open":true}},"input_route":false}`}, map[string]int{}
	fr.st.mu.Unlock()
	w := fr.req("GET", "/api/rc/tower/runner/gate?elevation="+runnerElev, fr.tok, nil)
	expectCode(t, "poll", w, 200, `"input_route":true`)
	expectCode(t, "poll", w, 200, `"text":"Code:"`)
	if l := fr.logLines("runner/gate-poll"); len(l) != 1 || strings.Contains(jsonStr(l), "Code:") {
		t.Fatalf("log %v", l)
	}
}

// What this server does not know under /api/rc/ stays here: a server without the input route must not hand what he typed to agent-deck.
func TestUnknownRCPathNeverReachesAgentDeck(t *testing.T) {
	var got []string
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		got = append(got, r.Method+" "+r.URL.Path+" "+string(b))
	}))
	defer up.Close()
	fr := newFileRig(t)
	u, _ := url.Parse(up.URL)
	s := newServer(config{agentdeckURL: up.URL, homeDir: fr.s.cfg.homeDir, webDir: t.TempDir(), token: "shared"}, u)
	s.tokens = fr.s.tokens
	h := s.routes()
	for _, c := range [][2]string{{"POST", "/api/rc/tower/runner/later"}, {"GET", "/api/rc/nothing"}, {"DELETE", "/api/rc/"}, {"GET", "/api/rc/tower/runner/input"}} {
		r := httptest.NewRequest(c[0], c[1], strings.NewReader(`{"text":"`+typed+`"}`))
		r.Header.Set("Authorization", "Bearer "+fr.tok)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != 404 && w.Code != 405 {
			t.Errorf("%v: %d %s", c, w.Code, w.Body)
		}
	}
	if len(got) != 0 {
		t.Fatalf("agent-deck got %q", got)
	}
}

// A Send without an answer: the phone takes the ticket back. No text goes along, and only tower's own word about it comes through.
func TestRunnerInputVoid(t *testing.T) {
	rc, out := 0, `{"ok": true, "used": false}`
	fr, got := inputRig(t, &rc, &out)
	body := inputBody(map[string]any{"text": nil, "void": true})
	w := fr.req("POST", "/api/rc/tower/runner/input", fr.tok, body)
	expectCode(t, "void", w, 200, `"used":false`)
	dt, _ := fr.s.tokens.find(fr.tok)
	want := "input --elevation " + runnerElev + " --device " + dt.ID + " --run ask1:0:bbbbbbbb:r50b7656d --ticket " + strings.Repeat("ab", 16) + " --void <"
	if len(*got) != 1 || (*got)[0] != want {
		t.Fatalf("got %q\nwant %q", *got, want)
	}
	out = `{"ok": true, "used": true, "part": true, "more": "` + typed + `"}`
	w = fr.req("POST", "/api/rc/tower/runner/input", fr.tok, body)
	expectCode(t, "used in part", w, 200, `"part":true`)
	if strings.Contains(w.Body.String(), typed[:8]) {
		t.Errorf("passed on: %s", w.Body)
	}
	out = `{"ok": true}`
	expectCode(t, "tower does not say which", fr.req("POST", "/api/rc/tower/runner/input", fr.tok, body), 502, "unknown")
	n := len(*got)
	expectCode(t, "with text", fr.req("POST", "/api/rc/tower/runner/input", fr.tok, inputBody(map[string]any{"void": true})), 400, "input-bad")
	if len(*got) != n {
		t.Error("tower was called")
	}
}

// The phone gives up after 12 seconds: tower gets less than that for one line or a stop, so that the answer still reaches the phone.
func TestRunnerLiveIsShort(t *testing.T) {
	fr := newFileRig(t)
	var left time.Duration
	fr.s.towerExec = func(ctx context.Context, argv []string) (int, string) {
		d, _ := ctx.Deadline()
		left = time.Until(d)
		return 0, `{"ok": true}`
	}
	for _, op := range []string{"input", "stop"} {
		left = 0
		fr.req("POST", "/api/rc/tower/runner/"+op, fr.tok, inputBody(nil))
		if left <= 0 || left > runnerLiveTimeout || runnerLiveTimeout >= 12*time.Second {
			t.Errorf("%s: %v", op, left)
		}
	}
}
