package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type shareEnv struct {
	cardEnv
	home string
	tok  string
}

func sum(b string) string { h := sha256.Sum256([]byte(b)); return hex.EncodeToString(h[:]) }

func newShareEnv(t *testing.T) shareEnv {
	t.Helper()
	e := newCardEnv(t)
	home, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	e.s.cfg.homeDir = home
	_, tok, _ := e.s.tokens.mint("share-phone", "act")
	return shareEnv{e, home, tok}
}

func (e shareEnv) put(t *testing.T, name, text string) string {
	t.Helper()
	p := name
	if !filepath.IsAbs(p) {
		p = filepath.Join(e.home, name)
	}
	mustMkdir(t, filepath.Dir(p))
	if err := os.WriteFile(p, []byte(text), 0o600); err != nil {
		t.Fatal(err)
	}
	return p
}

func listed(p, text string) map[string]any {
	return map[string]any{"file": p, "sha256": sum(text), "size": len(text)}
}

// list makes tower's overview with one ask "give" that carries these entries.
func (e shareEnv) list(t *testing.T, detail string, share ...any) {
	t.Helper()
	ask := map[string]any{"id": "give", "text": "send it", "detail": detail}
	if share != nil {
		ask["share"] = share
	}
	b, _ := json.Marshal(map[string]any{"generated_at": "2026-12-26T00:00:00Z", "waiting": []any{ask}})
	e.write(t, "state/overview/overview.json", string(b))
	at := time.Now().Add(time.Duration(shareTick.add()) * time.Hour)
	if err := os.Chtimes(e.ov, at, at); err != nil {
		t.Fatal(err)
	}
}

type tick int

var shareTick tick

func (n *tick) add() int { *n++; return int(*n) }

func (e shareEnv) do(method, url, body string, more ...string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, url, strings.NewReader(body))
	r.RemoteAddr = "127.0.0.1:50000"
	r.Header.Set("Authorization", "Bearer "+e.tok)
	r.Header.Set("Tailscale-User-Login", "op@example.com")
	for i := 0; i+1 < len(more); i += 2 {
		r.Header.Set(more[i], more[i+1])
	}
	w := httptest.NewRecorder()
	mux := http.NewServeMux()
	mux.Handle("POST /api/rc/tower/share/open", e.s.auth(e.s.authAct(http.HandlerFunc(e.s.handleShareOpen))))
	mux.HandleFunc("GET "+shareRawPath+"{ticket}/{name}", e.s.handleShareRaw)
	mux.HandleFunc("GET /api/rc/sentfile/raw/{ticket}/{name}", e.s.handleSentFileRaw)
	mux.ServeHTTP(w, r)
	return w
}

func (e shareEnv) open(index int, sha string, more ...string) (int, map[string]any) {
	w := e.do("POST", "/api/rc/tower/share/open", fmt.Sprintf(`{"ask":"give","index":%d,"sha256":%q}`, index, sha), more...)
	var out map[string]any
	_ = json.Unmarshal(w.Body.Bytes(), &out)
	return w.Code, out
}

func TestShareGivesExactlyTheListedFile(t *testing.T) {
	e := newShareEnv(t)
	a, b := e.put(t, "out/letter.pdf", "%PDF letter"), e.put(t, "out/app_1.0.deb", "!<arch> deb")
	page := e.put(t, "out/my-token-page.md", "# old token\n")
	const source = "<html><head></head><body>x</body></html>"
	html := e.put(t, "out/list.html", source)
	e.list(t, "see "+page, listed(a, "%PDF letter"), listed(b, "!<arch> deb"), listed(page, "# old token\n"), listed(html, source),
		map[string]any{"text": "Hello,\nthe files.", "label": "For the customer"})
	_, c := e.get("give")
	got, _ := json.Marshal(c["share"])
	var v []shareView
	_ = json.Unmarshal(got, &v)
	if len(v) != 5 || v[0].Kind != "pdf" || v[1].Kind != "download" || v[2].Kind != "text" || v[3].Kind != "html" || v[4].Kind != "words" || v[4].Text != "Hello,\nthe files." || v[4].Label != "For the customer" {
		t.Fatalf("card: %s", got)
	}
	for _, x := range v {
		if x.Why != "" {
			t.Errorf("%s: %s", x.Name, x.Why)
		}
	}
	// the page that the viewer refuses opens as the listed file
	p, _ := json.Marshal(c["pages"])
	if !strings.Contains(string(p), `"share":3`) || strings.Contains(string(p), "why") {
		t.Errorf("pages: %s", p)
	}
	for i, want := range []struct{ body, ctype, disp string }{{"%PDF letter", "application/pdf", "inline"}, {"!<arch> deb", "application/octet-stream", `attachment; filename="app_1.0.deb"`}, {"# old token\n", "text/plain; charset=utf-8", "inline"}} {
		code, o := e.open(i, v[i].SHA256)
		if code != 200 {
			t.Fatalf("open %d: %d %v", i, code, o)
		}
		url := o["url"].(string)
		if w := e.do("GET", url, ""); w.Code != 200 || w.Body.String() != want.body {
			t.Errorf("download %d: %d %q", i, w.Code, w.Body)
		}
		w := e.do("GET", url+"?view=1", "")
		if w.Code != 200 || w.Body.String() != want.body || w.Header().Get("Content-Type") != want.ctype || w.Header().Get("Content-Disposition") != want.disp || w.Header().Get("X-Content-Type-Options") != "nosniff" {
			t.Errorf("raw %d: %d %q %v", i, w.Code, w.Body, w.Header())
		}
	}
	_, o := e.open(3, v[3].SHA256)
	url := o["url"].(string)
	for _, query := range []string{"", "?view=", "?view=wrong", "?view=1&view=0"} {
		w := e.do("GET", url+query, "")
		if w.Code != 200 || w.Body.String() != source {
			t.Errorf("HTML download %q: status %d, got %d bytes, want the listed %d bytes", query, w.Code, w.Body.Len(), len(source))
		}
		h := w.Header()
		if h.Get("Content-Disposition") != `attachment; filename="list.html"` || h.Get("Content-Type") != "application/octet-stream" ||
			h.Get("X-Content-Type-Options") != "nosniff" || h.Get("Cache-Control") != "no-store" || h.Get("Content-Security-Policy") != sentCSPInert {
			t.Errorf("HTML download %q: %v", query, h)
		}
	}
	w := e.do("GET", url+"?view=1", "")
	if w.Code != 200 || w.Header().Get("Content-Type") != "text/html; charset=utf-8" || !strings.Contains(w.Body.String(), sentShim) {
		t.Errorf("HTML viewer missing its script or type: %d %v", w.Code, w.Header())
	}
	if !strings.HasPrefix(w.Header().Get("Content-Security-Policy"), "sandbox allow-scripts") || !strings.Contains(w.Header().Get("Content-Security-Policy"), "connect-src 'none'") {
		t.Errorf("html csp: %v", w.Header())
	}
	if code, _ := e.open(4, sum("Hello,\nthe files.")); code != 409 {
		t.Errorf("a text is not a file: %d", code)
	}
}

func TestShareRefuses(t *testing.T) {
	const text = "the text of it"
	e := newShareEnv(t)
	good := e.put(t, "out/a.txt", text)
	if err := os.Symlink(good, filepath.Join(e.home, "out/link.txt")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(e.home, "out"), filepath.Join(e.home, "way")); err != nil {
		t.Fatal(err)
	}
	e.put(t, "out/two.txt", text)
	if err := os.Link(filepath.Join(e.home, "out/two.txt"), filepath.Join(e.home, "out/second.txt")); err != nil {
		t.Fatal(err)
	}
	outside, err := os.MkdirTemp("/var/tmp", "share-test-")
	if err != nil {
		t.Skip("no /var/tmp")
	}
	defer os.RemoveAll(outside)
	e.put(t, filepath.Join(outside, "a.txt"), text)
	mustMkdir(t, filepath.Join(e.home, "out/dir.txt"))
	for name, p := range map[string]string{
		"a link":                "out/link.txt",
		"a link on the way":     "way/a.txt",
		"a second name":         "out/second.txt",
		"outside":               filepath.Join(outside, "a.txt"),
		"a folder":              "out/dir.txt",
		"not there":             "out/none.txt",
		"hidden folder":         ".ssh/config.txt",
		"hidden file":           "out/.env",
		"own state":             ".agent-deck/deck-remote-tokens.json",
		"claude settings":       ".claude/settings.json",
		"key by name":           "out/server.key",
		"key by name, case":     "out/SERVER.KEY",
		"ssh key":               "out/id_ed25519",
		"database":              "out/state.db-wal",
		"cluster login":         "out/kubeconfig-prod.yaml",
		"folder for secrets":    "Secrets/a.txt",
		"dots":                  e.home + "/out/../out/a.txt",
		"relative":              "@out/a.txt",
		"a line break in there": "out/a\nb.txt",
	} {
		t.Run(name, func(t *testing.T) {
			full := p
			if rel, ok := strings.CutPrefix(p, "@"); ok {
				full = rel
			} else if !filepath.IsAbs(p) {
				full = filepath.Join(e.home, p)
				if _, err := os.Lstat(full); err != nil && name != "not there" {
					e.put(t, p, text)
				}
			}
			e.list(t, "x", listed(full, text))
			if code, o := e.open(0, sum(text)); code == 200 || o["url"] != nil {
				t.Fatalf("opened: %d %v", code, o)
			}
			_, c := e.get("give")
			if l := c["share"].([]any)[0].(map[string]any); l["why"] == nil || l["why"] == "" {
				t.Errorf("the card does not say why: %v", l)
			}
		})
	}
	// checkouts of sessions are hidden folders that count
	for _, p := range []string{"src/x/.worktrees/y/a.md", "src/x/.claude/worktrees/y/a.md"} {
		e.list(t, "x", listed(e.put(t, p, text), text))
		if code, o := e.open(0, sum(text)); code != 200 {
			t.Errorf("%s: %d %v", p, code, o)
		}
	}
	// the phone names no path, and no other place, checksum or ask
	e.list(t, "x", listed(good, text))
	for _, body := range []string{
		`{"ask":"give","index":0,"sha256":"` + sum("other") + `"}`, `{"ask":"give","index":1,"sha256":"` + sum(text) + `"}`, `{"ask":"give","index":-1,"sha256":"` + sum(text) + `"}`,
		`{"ask":"give","sha256":"` + sum(text) + `"}`, `{"ask":"gone","index":0,"sha256":"` + sum(text) + `"}`, `{"ask":"give","index":0,"path":"` + good + `"}`, `{"path":"` + good + `"}`, `x`} {
		if w := e.do("POST", "/api/rc/tower/share/open", body); w.Code == 200 {
			t.Errorf("%s: %s", body, w.Body)
		}
	}
	// who asks
	_, ro, _ := e.s.tokens.mint("reader", "ro")
	for _, h := range [][]string{{"Authorization", "Bearer " + ro}, {"Authorization", "Bearer " + e.s.cfg.token}, {"Tailscale-User-Login", "else@example.com"}, {"Tailscale-User-Login", ""}} {
		if code, _ := e.open(0, sum(text), h...); code == 200 {
			t.Errorf("opened with %v", h)
		}
	}
	// entries that are not in order
	for _, bad := range []map[string]any{{"file": good, "size": len(text)}, {"file": good, "sha256": sum(text)}, {"file": good, "sha256": sum(text), "size": -1}, {"file": good, "sha256": sum(text), "size": 1.5},
		{"sha256": sum(text), "size": len(text)}, {"file": good, "text": "both", "sha256": sum(text), "size": len(text)}} {
		e.list(t, "x", bad)
		if code, _ := e.open(0, sum(text)); code == 200 {
			t.Errorf("opened %v", bad)
		}
	}
}

func TestShareReadsAtTheTap(t *testing.T) {
	const text, other = "as it was listed", "as it became now"
	e := newShareEnv(t)
	p := e.put(t, "a.txt", text)
	e.list(t, "x", listed(p, text))
	code, o := e.open(0, sum(text))
	if code != 200 {
		t.Fatal(code, o)
	}
	url := o["url"].(string)
	e.put(t, "a.txt", other) // same size
	if w := e.do("GET", url, ""); w.Code != 409 || strings.Contains(w.Body.String(), "became") || !strings.Contains(w.Body.String(), "changed since tower listed it") {
		t.Errorf("link after a change: %d %s", w.Code, w.Body)
	}
	if code, o := e.open(0, sum(text)); code != 409 {
		t.Errorf("open after a change: %d %v", code, o)
	}
	e.put(t, "a.txt", "longer than it was listed")
	if _, c := e.get("give"); c["share"].([]any)[0].(map[string]any)["why"] != shareChanged {
		t.Errorf("the card offers a file of another size: %v", c["share"])
	}
	e.put(t, "a.txt", other)
	// tower lists the new one: the old card's checksum no longer opens anything, and the old link neither
	e.list(t, "x", listed(p, other))
	if code, _ := e.open(0, sum(text)); code != 409 {
		t.Errorf("old card: %d", code)
	}
	if w := e.do("GET", url, ""); w.Code != 409 {
		t.Errorf("old link: %d", w.Code)
	}
	code, o = e.open(0, sum(other))
	if code != 200 {
		t.Fatal(code, o)
	}
	url = o["url"].(string)
	// the link is for the operator's own phone, and not for the other raw route
	if w := e.do("GET", url, "", "Tailscale-User-Login", "else@example.com"); w.Code != 403 {
		t.Errorf("somebody else: %d", w.Code)
	}
	if w := e.do("GET", strings.Replace(url, "tower/share", "sentfile", 1), ""); w.Code == 200 {
		t.Error("a link for an ask opened as a sent file")
	}
	// the ask closes: so do its links
	e.write(t, "state/overview/overview.json", cardOverview)
	at := time.Now().Add(9999 * time.Hour)
	_ = os.Chtimes(e.ov, at, at)
	if w := e.do("GET", url, ""); w.Code != 404 {
		t.Errorf("closed ask: %d", w.Code)
	}
}

func TestShareIsInTheFingerprintOfItsCard(t *testing.T) {
	e := newShareEnv(t)
	rev := func() string { _, c := e.get("give"); s, _ := c["card_rev"].(string); return s }
	e.list(t, "x")
	bare := rev()
	p := e.put(t, "a.txt", "one")
	e.list(t, "x", listed(p, "one"))
	one := rev()
	p = e.put(t, "a.txt", "two")
	e.list(t, "x", listed(p, "two"))
	if two := rev(); bare == "" || one == bare || two == one {
		t.Errorf("%s %s %s", bare, one, two)
	}
}

func TestShareTextThatIsNoText(t *testing.T) {
	e := newShareEnv(t)
	p := e.put(t, "a.log", "x\xff\xfe")
	e.list(t, "x", listed(p, "x\xff\xfe"))
	_, o := e.open(0, sum("x\xff\xfe"))
	if w := e.do("GET", o["url"].(string)+"?view=1", ""); w.Header().Get("Content-Type") != "application/octet-stream" {
		t.Errorf("%v", w.Header())
	}
}

func TestShareLimits(t *testing.T) {
	e := newShareEnv(t)
	p := filepath.Join(e.home, "big.bin")
	f, err := os.Create(p)
	if err != nil {
		t.Fatal(err)
	}
	size := int64(sentFileMaxBytes + 1)
	_ = f.Truncate(size)
	h := sha256.New()
	_, _ = io.Copy(h, f)
	f.Close()
	sha := hex.EncodeToString(h.Sum(nil))
	e.list(t, "x", map[string]any{"file": p, "sha256": sha, "size": size})
	if code, o := e.open(0, sha); code != 413 {
		t.Errorf("%d %v", code, o)
	}
	var many []any
	for range shareMax + 3 {
		many = append(many, map[string]any{"text": "t"})
	}
	e.list(t, "x", many...)
	if _, c := e.get("give"); len(c["share"].([]any)) != shareMax {
		t.Error("more entries than the limit")
	}
}

func TestShareLinkStaysOutOfTheLog(t *testing.T) {
	if got := redactSentTicket(shareRawPath + "abc123/letter.pdf"); got != shareRawPath+"…/letter.pdf" {
		t.Error(got)
	}
}
