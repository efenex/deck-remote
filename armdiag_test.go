package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

func armDiagServer(t *testing.T) (*server, http.Handler) {
	t.Helper()
	s := testServer(t, config{token: "tok", homeDir: t.TempDir()})
	return s, s.routes()
}

func armDiagDo(h http.Handler, method, body, token string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, "/api/rc/arm-diag", strings.NewReader(body))
	if token != "" {
		r.Header.Set("Authorization", "Bearer "+token)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

func TestArmDiagNeedsAuth(t *testing.T) {
	_, h := armDiagServer(t)
	for _, m := range []string{"POST", "GET"} {
		if w := armDiagDo(h, m, `{"steps":[]}`, ""); w.Code != http.StatusUnauthorized {
			t.Errorf("%s without a token = %d", m, w.Code)
		}
	}
}

func TestArmDiagKeepsLastNAndLogsOneLine(t *testing.T) {
	_, h := armDiagServer(t)
	var buf bytes.Buffer
	log.SetOutput(&buf)
	defer log.SetOutput(os.Stderr)
	for i := 0; i < armDiagKeep+5; i++ {
		body := fmt.Sprintf(`{"trigger":"button","steps":[{"id":"a","ok":false,"name":"TypeError","message":"Load failed","ms":%d}]}`, i)
		if w := armDiagDo(h, "POST", body, "tok"); w.Code != 200 {
			t.Fatalf("post %d = %d %s", i, w.Code, w.Body)
		}
	}
	w := armDiagDo(h, "GET", "", "tok")
	var got struct{ Reports []armDiagReport }
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || len(got.Reports) != armDiagKeep {
		t.Fatalf("reports = %d err %v", len(got.Reports), err)
	}
	if got.Reports[0].Steps[0].MS != 5 || got.Reports[armDiagKeep-1].Steps[0].MS != armDiagKeep+4 || got.Reports[0].At == "" {
		t.Errorf("not the last %d, oldest first: %+v", armDiagKeep, got.Reports[0])
	}
	if n := strings.Count(buf.String(), "arm-diag: "); n != armDiagKeep+5 {
		t.Errorf("log lines = %d", n)
	}
}

func TestArmDiagRefusesBigAndBadBodies(t *testing.T) {
	_, h := armDiagServer(t)
	if w := armDiagDo(h, "POST", `{"verdict":"`+strings.Repeat("x", armDiagMaxBody)+`"}`, "tok"); w.Code != http.StatusBadRequest {
		t.Errorf("oversize = %d", w.Code)
	}
	if w := armDiagDo(h, "POST", `not json`, "tok"); w.Code != http.StatusBadRequest {
		t.Errorf("bad json = %d", w.Code)
	}
}

func TestArmDiagCapsFlattensAndStripsQueries(t *testing.T) {
	_, h := armDiagServer(t)
	var buf bytes.Buffer
	log.SetOutput(&buf)
	defer log.SetOutput(os.Stderr)
	steps := make([]armDiagStep, armDiagMaxSteps+10)
	for i := range steps {
		steps[i] = armDiagStep{ID: "s", Message: "boom\nFAKE LOG LINE https://x/cb?code=SECRETCODE&state=SECRETSTATE&client_nonce=NONCE1 " + strings.Repeat("y", 500)}
	}
	b, _ := json.Marshal(armDiagReport{Verdict: "v\nw", Steps: steps,
		Violations: []armDiagViolation{{Directive: "connect-src", Blocked: "https://v.example.ts.net/p?token=TOK", Policy: "connect-src 'self'\n"}}})
	if w := armDiagDo(h, "POST", string(b), "tok"); w.Code != 200 {
		t.Fatalf("post = %d %s", w.Code, w.Body)
	}
	out := buf.String()
	for _, l := range strings.Split(out, "\n") {
		if strings.Contains(l, "FAKE LOG LINE") != strings.Contains(l, "arm-diag: ") && l != "" && !strings.Contains(l, "/api/rc/arm-diag") {
			t.Errorf("a newline in a report split the log: %q", l)
		}
	}
	if strings.Count(out, "arm-diag: ") != 1 {
		t.Errorf("want one arm-diag line: %q", out)
	}
	for _, secret := range []string{"SECRETCODE", "SECRETSTATE", "NONCE1", "TOK\""} {
		if strings.Contains(out, secret) {
			t.Errorf("log leaks %s", secret)
		}
	}
	var got struct{ Reports []armDiagReport }
	_ = json.Unmarshal(armDiagDo(h, "GET", "", "tok").Body.Bytes(), &got)
	r := got.Reports[0]
	if len(r.Steps) != armDiagMaxSteps || len(r.Steps[0].Message) > armDiagMaxStr+3 || strings.ContainsAny(r.Steps[0].Message+r.Verdict, "\n") {
		t.Errorf("not capped/flattened: %d steps, %q", len(r.Steps), r.Steps[0].Message)
	}
	if strings.Contains(r.Violations[0].Blocked, "TOK") {
		t.Errorf("violation kept a query: %q", r.Violations[0].Blocked)
	}
}
