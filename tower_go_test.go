package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestGoLinkOnTheCard(t *testing.T) {
	e := newCardEnv(t)
	_, bare := e.get("card")
	if bare["go"] != nil {
		t.Fatal("a go without a link")
	}
	link := func(url, word string) string {
		return strings.Replace(cardOverview, `"choices_rev":"r1"`, `"choices_rev":"r1","go_page":[{"title":"bb-seat","word":"`+word+`","url":"`+url+`"}]`, 1)
	}
	e.s.cfg.towerGoPage = "https://x/"
	for _, bad := range []string{link("http://x/", "go a"), link("javascript:alert(1)", "go a"), link("https://me@x/", "go a"), link("https://x/", "yes"), link("https://x/", "go a; ls")} {
		e.write(t, "state/overview/overview.json", bad)
		if _, c := e.get("card"); c["go"] != nil || c["card_rev"] != bare["card_rev"] {
			t.Errorf("%v", c["go"])
		}
	}
	e.s.cfg.towerGoPage = ""
	good := link("https://laptop.example/#bb-seat/go%20a", "go a")
	e.write(t, "state/overview/overview.json", good)
	if _, c := e.get("card"); c["go"] != nil {
		t.Error("a link while the switch is off")
	}
	e.s.cfg.towerGoPage = "https://laptop.example/"
	for i, bad := range []string{"https://laptop.example.evil/#x", "https://laptop.example:8444/#x", "https://evil/#laptop.example/", "https://laptop.example/other#x", "https://laptop.example/?x#y", "https://laptop.example@evil/"} {
		e.write(t, "state/overview/overview.json", link(bad, "go a")+strings.Repeat(" ", i+1))
		if _, c := e.get("card"); c["go"] != nil {
			t.Errorf("%s: %v", bad, c["go"])
		}
	}
	e.write(t, "state/overview/overview.json", good+strings.Repeat(" ", 20))
	_, c := e.get("card")
	if l, _ := c["go"].([]any); len(l) != 1 || c["card_rev"] == bare["card_rev"] {
		t.Fatalf("%v", c["go"])
	}
	_, raw, _ := e.s.tokens.mint("go-phone", "act")
	runs := 0
	answer := `{"go": [{"state": "ready", "since": "2027-01-01T10:00:00Z"}]}`
	e.s.towerExec = func(_ context.Context, argv []string) (int, string) {
		runs++
		if len(argv) != 4 || !strings.HasSuffix(argv[2], "/scripts/go_look.py") || argv[3] != "card" {
			t.Errorf("%q", argv)
		}
		return 0, answer
	}
	get := func(id, tok string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("GET", "/api/rc/tower/go?ask="+id, nil)
		r.RemoteAddr = "127.0.0.1:50000"
		r.Header.Set("Authorization", "Bearer "+tok)
		r.Header.Set("Tailscale-User-Login", "op@example.com")
		w := httptest.NewRecorder()
		e.s.auth(e.s.authAct(http.HandlerFunc(e.s.handleTowerGo))).ServeHTTP(w, r)
		return w
	}
	for range 3 {
		if w := get("card", raw); w.Code != 200 || !strings.Contains(w.Body.String(), `"ready"`) {
			t.Fatalf("%d %s", w.Code, w.Body)
		}
	}
	if runs != 1 {
		t.Errorf("%d looks", runs)
	}
	if w := get("plain", raw); w.Code != 404 {
		t.Errorf("an ask without a go: %d", w.Code)
	}
	if w := get("card", e.s.cfg.token); w.Code == 200 {
		t.Error("the shared token")
	}
	answer, e.s.goLook.at = "no json", nil
	if w := get("card", raw); w.Code != 502 {
		t.Errorf("%d", w.Code)
	}
}
