package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
)

// Video and sound play in the viewer. The bytes here are HTML with a script on purpose: a false
// extension may give a film that does not play, never a page.
func TestSentServeMedia(t *testing.T) {
	const page = "<!doctype html><script>alert(1)</script>"
	s, root, _, _ := sentServer(t)
	names := map[string]struct{ kind, ctype, disposition string }{
		"a.mp4":  {"video", "video/mp4", "inline"},
		"a.mov":  {"video", "video/quicktime", "inline"},
		"a.mp3":  {"audio", "audio/mpeg", "inline"},
		"a.m4a":  {"audio", "audio/mp4", "inline"},
		"a.WAV":  {"audio", "audio/wav", "inline"},
		"a.svg":  {"download", "application/octet-stream", `attachment; filename="a.svg"`},
		"a.zip":  {"download", "application/octet-stream", `attachment; filename="a.zip"`},
		"a.docx": {"download", "application/octet-stream", `attachment; filename="a.docx"`},
	}
	var lines []string
	card := func(name string) string { return "toolu_" + strings.ReplaceAll(name, ".", "_") }
	for name := range names {
		p := filepath.Join(root, name)
		mustWrite(t, p, page)
		lines = append(lines, sufUse(card(name), "", p), sufResult(card(name), "", att{path: p, size: int64(len(page))}))
	}
	sentServerReuse(t, s, lines...)
	tok := s.testDocToken(t)
	for name, want := range names {
		w := sentOpen(t, s, tok, card(name), 0)
		var res struct{ URL, Kind, Type string }
		_ = json.Unmarshal(w.Body.Bytes(), &res)
		if w.Code != 200 || res.Kind != want.kind || res.Type != want.ctype {
			t.Fatalf("%s open: %d %s", name, w.Code, w.Body.String())
		}
		get := func(rng string) *httptest.ResponseRecorder {
			r := httptest.NewRequest("GET", res.URL, nil)
			r.RemoteAddr = "127.0.0.1:1234"
			if rng != "" {
				r.Header.Set("Range", rng)
			}
			g := httptest.NewRecorder()
			s.routes().ServeHTTP(g, r)
			h := g.Header()
			for k, v := range map[string]string{
				"Content-Type": want.ctype, "Content-Disposition": want.disposition, "Content-Security-Policy": sentCSPInert,
				"X-Content-Type-Options": "nosniff", "Cache-Control": "no-store", "Cross-Origin-Resource-Policy": "same-origin",
				"Referrer-Policy": "no-referrer", "Accept-Ranges": "bytes",
			} {
				if h.Get(k) != v {
					t.Errorf("%s %q %s: %q, want %q", name, rng, k, h.Get(k), v)
				}
			}
			return g
		}
		if g := get(""); g.Code != 200 || g.Body.String() != page {
			t.Errorf("%s: %d, %d bytes; the shim is for pages only", name, g.Code, g.Body.Len())
		}
		if g := get("bytes=0-1"); g.Code != http.StatusPartialContent || g.Body.String() != page[:2] || g.Header().Get("Content-Range") == "" {
			t.Errorf("%s first two bytes: %d %q %q", name, g.Code, g.Body.String(), g.Header().Get("Content-Range"))
		}
	}
	if !strings.HasPrefix(sentCSPInert, "sandbox; default-src 'none';") {
		t.Errorf("inert policy: %q", sentCSPInert)
	}
}
