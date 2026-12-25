package main

import (
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// A settings file from before a switch existed must not read as "off".
func TestPrefsFileMissingFieldsKeepDefaults(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "deck-remote-push-prefs.json"), []byte(`{"approve":false}`), 0o600); err != nil {
		t.Fatal(err)
	}
	pm, err := newPushManager(dir, "")
	if err != nil {
		t.Fatal(err)
	}
	want := defaultPushPrefs()
	want.Approve = false
	if pm.prefs != want {
		t.Fatalf("%+v, want %+v", pm.prefs, want)
	}
}

// One switch changes one setting, for a device that may act; a read-only one may look.
func TestPrefsChangeOneAndNeedAct(t *testing.T) {
	s, _ := runServer(t)
	pm, err := newPushManager(t.TempDir(), "")
	if err != nil {
		t.Fatal(err)
	}
	s.push = pm
	pm.setPrefs(pushPrefs{Approve: true, Stall: true, QuietOn: true, QuietStart: 1320, QuietEnd: 420})
	before := pm.prefs
	h := s.routes()
	call := func(method, tok, body string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, "/api/rc/push/prefs", strings.NewReader(body))
		r.Header.Set("Authorization", "Bearer "+tok)
		r.RemoteAddr = "127.0.0.1:5555"
		r.Header.Set("Tailscale-User-Login", "ruben@example.com")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w
	}
	ro, act := mintTok(t, s, "tablet"), mintTok(t, s, "phone", "act")
	if w := call("POST", ro, `{"approve":false}`); w.Code != 403 || pm.prefs != before {
		t.Fatalf("read-only device: %d %+v", w.Code, pm.prefs)
	}
	if w := call("GET", ro, ""); w.Code != 200 || !strings.Contains(w.Body.String(), `"quietStart":1320`) {
		t.Fatalf("GET: %d %s", w.Code, w.Body.String())
	}
	if w := call("POST", act, `{"finished":true}`); w.Code != 200 || !strings.Contains(w.Body.String(), `"finished":true`) {
		t.Fatalf("act: %d %s", w.Code, w.Body.String())
	}
	before.Finished = true
	if pm.prefs != before {
		t.Fatalf("one switch changed more: %+v, want %+v", pm.prefs, before)
	}
	if w := call("POST", act, `nonsense`); w.Code != 400 || pm.prefs != before {
		t.Fatalf("%d %+v", w.Code, pm.prefs)
	}
}
