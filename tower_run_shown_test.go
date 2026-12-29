package main

import (
	"encoding/json"
	"strings"
	"testing"
)

// shownFor is the folder and time limit that the sheet shows for a line of the stub runners.
func shownFor(sha string) (string, int) {
	switch sha {
	case shaRo, shaProg:
		return "/Users/op", 120
	case shaPhone:
		return "/Users/op/src", 900
	}
	return "/Users/op", 900
}

// runBody is the body the sheet posts to run and to run/challenge.
func runBody(item int, sha string) map[string]any {
	cwd, timeout := shownFor(sha)
	return map[string]any{"ask": "ask1", "item": item, "sha256": sha, "cwd": cwd, "timeout": timeout}
}

// Bodies that do not say what the runner says now: a re-sign while the sheet was open, or a page
// from before this check.
func notShown(item int, sha string) map[string]map[string]any {
	out := map[string]map[string]any{}
	for name, change := range map[string]func(map[string]any){
		"other folder": func(b map[string]any) { b["cwd"] = "/tmp" },
		"other limit":  func(b map[string]any) { b["timeout"] = 5 },
		"empty folder": func(b map[string]any) { b["cwd"] = "" },
		"no folder":    func(b map[string]any) { delete(b, "cwd") },
		"no limit":     func(b map[string]any) { delete(b, "timeout") },
	} {
		b := runBody(item, sha)
		change(b)
		out[name] = b
	}
	return out
}

// A read-only line: the start compares the folder and the limit of the sheet with the signed ones, and hands them to the runner,
// which compares again under its own lock.
func TestRunStartsOnlyWithWhatTheSheetShowed(t *testing.T) {
	for name, body := range notShown(0, shaRo) {
		s, st := runServer(t)
		tok := mintTok(t, s, "p", "act", "run:ro")
		w := runReq(s, tok, "POST", "/api/rc/tower/run", jsonStr(body), s.handleTowerRun)
		if w.Code != 409 || !strings.Contains(w.Body.String(), `"refused":"params-changed"`) {
			t.Errorf("%s: %d %s", name, w.Code, w.Body.String())
		}
		if st.count("run") != 0 {
			t.Errorf("%s: the runner was started", name)
		}
	}
	s, st := runServer(t)
	tok := mintTok(t, s, "p", "act", "run:ro")
	if w := runReq(s, tok, "POST", "/api/rc/tower/run", jsonStr(runBody(0, shaRo)), s.handleTowerRun); w.Code != 202 {
		t.Fatalf("as shown: %d %s", w.Code, w.Body.String())
	}
	argv := st.calls[len(st.calls)-1]
	if argvFlag(argv, "--expect-cwd") != "/Users/op" || argvFlag(argv, "--expect-timeout") != "120" {
		t.Fatalf("argv: %q", argv)
	}
}

// A line behind Face ID: no challenge for another folder or limit than shown, so no Face ID prompt either; and the start compares too.
func TestChallengeOnlyForWhatTheSheetShowed(t *testing.T) {
	e := pkServer(t)
	tok := mintTok(t, e.s, "phone", "act", "run:mut")
	a := newSoftAuth(t)
	e.enrol(a, tok)
	for name, body := range notShown(1, shaPhone) {
		w := e.req("POST", "/api/rc/tower/run/challenge", tok, body)
		if w.Code != 409 || strings.Contains(w.Body.String(), "options") {
			t.Errorf("challenge, %s: %d %s", name, w.Code, w.Body.String())
		}
		if m := e.lastLog("run/challenge"); m["allowed"] != false {
			t.Errorf("challenge, %s: log %v", name, m)
		}
	}
	asr := e.faceID(a, tok, 1, shaPhone)
	for name, body := range notShown(1, shaPhone) {
		body["assertion"] = json.RawMessage(asr)
		if w := e.req("POST", "/api/rc/tower/run", tok, body); w.Code != 409 {
			t.Errorf("run, %s: %d %s", name, w.Code, w.Body.String())
		}
	}
	if len(e.run.runs) != 0 {
		t.Fatalf("the runner was started: %q", e.run.runs)
	}
	expectCode(t, "as shown, the same Face ID still counts", e.postRunMut(tok, 1, shaPhone, asr), 202, `"id"`)
}
