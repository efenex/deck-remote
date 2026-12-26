package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

// A tower checkout with one page and three marked answers: light, heavy, and one without a mark.
const cardOverview = `{"generated_at":"2026-12-26T00:00:00Z","waiting":[
{"id":"card","text":"[your choice] who may open it?","detail":"**Now: one choice.**\nRead reports/page.md first.\nChecked: reports/source.md","items":[],"choices_rev":"r1",
 "choices":[{"reply":"card light","label":"Light","advice":true,"heavy":false},{"reply":"card heavy","label":"Heavy","heavy":true},{"reply":"card bare","label":"Bare"}]},
{"id":"plain","text":"no buttons","detail":"see /etc/passwd.txt and reports/gone.md"}]}`

type cardEnv struct {
	choiceEnv
	root string
	get  func(id string) (int, map[string]any)
}

func newCardEnv(t *testing.T) cardEnv {
	t.Helper()
	e := newChoiceEnv(t, `{"success":true,"delivery":"submitted"}`, 0)
	root := t.TempDir()
	for name, text := range map[string]string{"state/overview/overview.json": cardOverview, "state/asks.json": `{"card":{"title":"Who may open the card?","status":"open"}}`, "reports/page.md": "one\ntwo\n", "reports/source.md": "source\n"} {
		mustMkdir(t, filepath.Dir(filepath.Join(root, name)))
		if err := os.WriteFile(filepath.Join(root, name), []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	e.ov = filepath.Join(root, "state/overview/overview.json")
	e.s.cfg.towerRoot, e.s.cfg.towerOverview, e.s.cfg.docRoots = root, e.ov, root
	e.s.tower, e.s.towerAsks = newTowerStore(e.ov), newTowerStore(towerAsksPath(e.s.cfg))
	_, raw, _ := e.s.tokens.mint("phone-two", "act")
	get := func(id string) (int, map[string]any) {
		r := httptest.NewRequest("GET", "/api/rc/tower/card?ask="+id, nil)
		r.RemoteAddr = "127.0.0.1:50000"
		r.Header.Set("Authorization", "Bearer "+raw)
		r.Header.Set("Tailscale-User-Login", "op@example.com")
		w := httptest.NewRecorder()
		e.s.auth(e.s.authAct(http.HandlerFunc(e.s.handleTowerCard))).ServeHTTP(w, r)
		var out map[string]any
		_ = json.Unmarshal(w.Body.Bytes(), &out)
		return w.Code, out
	}
	return cardEnv{e, root, get}
}

// write changes a file of the fixture and makes sure its time moves (the stores re-read on that).
func (e cardEnv) write(t *testing.T, name, text string) {
	t.Helper()
	p := filepath.Join(e.root, name)
	if err := os.WriteFile(p, []byte(text), 0o600); err != nil {
		t.Fatal(err)
	}
	at := time.Now().Add(time.Duration(len(text)) * time.Second)
	if err := os.Chtimes(p, at, at); err != nil {
		t.Fatal(err)
	}
}

func (e cardEnv) card(t *testing.T) (rev string) {
	t.Helper()
	code, c := e.get("card")
	rev, _ = c["card_rev"].(string)
	if code != 200 || len(rev) != 64 {
		t.Fatalf("card: %d %v", code, c)
	}
	return rev
}

func answer(text, choice, card string) string {
	b, _ := json.Marshal(map[string]string{"ask": "card", "text": text, "choice_rev": choice, "card_rev": card})
	return string(b)
}

func TestCardCarriesWhatIsShown(t *testing.T) {
	e := newCardEnv(t)
	code, c := e.get("card")
	if code != 200 || c["title"] != "Who may open the card?" || c["choices_rev"] != "r1" || c["host"] != sentHost() || !strings.Contains(c["detail"].(string), "one choice") {
		t.Fatalf("%d %v", code, c)
	}
	sum := sha256.Sum256([]byte("one\ntwo\n"))
	want := []any{map[string]any{"path": "reports/page.md", "sha256": hex.EncodeToString(sum[:]), "size": 8.0, "lines": 2.0}}
	if !reflect.DeepEqual(c["pages"], want) { // and not the source on the "Checked:" line
		t.Fatalf("pages %v", c["pages"])
	}
	if e.card(t) != c["card_rev"] {
		t.Fatal("the same card twice has two fingerprints")
	}
	_, p := e.get("plain")
	pages := p["pages"].([]any)
	if len(pages) != 2 || pages[0].(map[string]any)["why"] == nil || pages[0].(map[string]any)["sha256"] != nil || pages[1].(map[string]any)["why"] != "not found" {
		t.Fatalf("a page the viewer refuses must say why: %v", pages)
	}
	if code, c := e.get("other"); code != 404 || c["code"] != "ask_closed" {
		t.Fatalf("closed ask: %d %v", code, c)
	}
}

func TestCardSendsALightAnswerAlone(t *testing.T) {
	e := newCardEnv(t)
	rev := e.card(t)
	for _, text := range []string{"card heavy", "card bare"} {
		if code, out := e.do(answer(text, "r1", rev)); code != 403 || out["code"] != "needs_face_id" {
			t.Fatalf("%s: %d %v", text, code, out)
		}
	}
	for _, body := range []string{answer("card heavy", "", rev), answer("card light", "", rev), answer("anything", "", rev)} { // typed, from a card
		if code, out := e.do(body); code != 400 || out["code"] != "card_answer" {
			t.Fatalf("%s: %d %v", body, code, out)
		}
	}
	if e.sends() != 0 {
		t.Fatal("something was sent")
	}
	if code, out := e.do(answer("card light", "r1", rev)); code != 202 {
		t.Fatalf("light: %d %v", code, out)
	}
	e.result(t)
	if e.sends() != 1 {
		t.Fatalf("sends = %d", e.sends())
	}
	// the second phone, and a double tap that got past the page
	e.forgetDup()
	if code, out := e.do(answer("card light", "r1", rev)); code != 409 || out["code"] != "already_sent" || e.sends() != 1 {
		t.Fatalf("again: %d %v", code, out)
	}
	// the repeat after a lost response, when the title changed meanwhile: not "nothing was sent"
	e.write(t, "state/asks.json", `{"card":{"title":"Something else?"}}`)
	if code, out := e.do(answer("card light", "r1", rev)); code != 409 || out["code"] != "already_sent" {
		t.Fatalf("repeat on a changed card: %d %v", code, out)
	}
}

func TestHeavyMarkMustBeABooleanFalse(t *testing.T) {
	for _, mark := range []string{`"no"`, `0`, `null`, `"false"`, `true`} {
		var ask map[string]any
		_ = json.Unmarshal([]byte(`{"choices":[{"reply":"x","heavy":`+mark+`}]}`), &ask)
		if choiceLight(ask, "x") {
			t.Errorf("heavy: %s counts as light", mark)
		}
	}
}

func TestChangedCardSendsNothing(t *testing.T) {
	changes := map[string]func(e cardEnv, t *testing.T){
		"title": func(e cardEnv, t *testing.T) { e.write(t, "state/asks.json", `{"card":{"title":"Something else?"}}`) },
		"page":  func(e cardEnv, t *testing.T) { e.write(t, "reports/page.md", "one\nTWO\n") },
		"page gone": func(e cardEnv, t *testing.T) {
			if err := os.Remove(filepath.Join(e.root, "reports/page.md")); err != nil {
				t.Fatal(err)
			}
		},
		// tower's own fingerprint stands still here: the card must see these by itself
		"text": func(e cardEnv, t *testing.T) {
			e.write(t, "state/overview/overview.json", strings.Replace(cardOverview, "who may open it?", "who may not?", 1))
		},
		"label": func(e cardEnv, t *testing.T) {
			e.write(t, "state/overview/overview.json", strings.Replace(cardOverview, `"Light"`, `"Dark"`, 1))
		},
		"hold": func(e cardEnv, t *testing.T) {
			e.write(t, "state/overview/overview.json", strings.Replace(cardOverview, `"items":[]`, `"items":[],"hold":"wait"`, 1))
		},
	}
	for name, change := range changes {
		t.Run(name, func(t *testing.T) {
			e := newCardEnv(t)
			rev := e.card(t)
			change(e, t)
			if code, out := e.do(answer("card light", "r1", rev)); code != 409 || out["code"] != "ask_changed" || e.sends() != 0 {
				t.Fatalf("%d %v", code, out)
			}
			if e.card(t) == rev {
				t.Fatal("the changed card kept its fingerprint")
			}
		})
	}
	t.Run("titles unreadable", func(t *testing.T) {
		e := newCardEnv(t)
		rev := e.card(t)
		e.write(t, "state/asks.json", `{"card":`)
		if code, out := e.do(answer("card light", "r1", rev)); code != 503 || out["code"] != "card_unchecked" || e.sends() != 0 {
			t.Fatalf("%d %v", code, out)
		}
	})
	t.Run("closed", func(t *testing.T) {
		e := newCardEnv(t)
		rev := e.card(t)
		e.write(t, "state/overview/overview.json", `{"waiting":[]}`)
		if code, out := e.do(answer("card light", "r1", rev)); code != 404 || out["code"] != "ask_closed" || e.sends() != 0 {
			t.Fatalf("%d %v", code, out)
		}
	})
}

// A light answer from the list, and text on an ask without buttons, go as they did.
func TestListAnswersThatStay(t *testing.T) {
	e := newCardEnv(t)
	for _, body := range []string{answer("card light", "r1", ""), `{"ask":"plain","text":"typed"}`} {
		if code, out := e.do(body); code != 202 {
			t.Fatalf("%s: %d %v", body, code, out)
		}
		e.result(t)
	}
}

func TestDocPaths(t *testing.T) {
	got := docPaths("ssh -t griffin less /a/b.full.md\nsee `reports/x.txt:12`, page.md and notes.txt; x.md/y a.md.bak ~/n.md. reports/x.txt again\n  Checked: secret.md\nz/k.mdx")
	want := []string{"/a/b.full.md", "reports/x.txt", "page.md", "~/n.md"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%q", got)
	}
}
