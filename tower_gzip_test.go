package main

import (
	"bytes"
	"compress/gzip"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestTowerGzip(t *testing.T) {
	s, _, _ := towerActServer(t)
	for path, handler := range map[string]http.HandlerFunc{
		"/api/rc/tower":       s.handleTower,
		"/api/rc/tower/model": s.handleTowerModel,
	} {
		t.Run(path, func(t *testing.T) {
			request := func(method, accept string) *httptest.ResponseRecorder {
				r := httptest.NewRequest(method, path, nil)
				if accept != "" {
					r.Header.Set("Accept-Encoding", accept)
				}
				w := httptest.NewRecorder()
				handler(w, r)
				return w
			}
			plain := request("GET", "")
			if plain.Code != 200 || plain.Header().Get("Content-Encoding") != "" || !bytes.Contains(plain.Body.Bytes(), []byte(`"enabled":true`)) {
				t.Fatal("expected plain JSON")
			}
			for _, accept := range []string{"gzip", "br, GZip;q=0.5", "*"} {
				w := request("GET", accept)
				if w.Header().Get("Content-Encoding") != "gzip" {
					t.Fatalf("no gzip for %q", accept)
				}
				if w.Header().Get("Content-Length") != "" {
					t.Fatal("unexpected length on compressed response")
				}
				z, err := gzip.NewReader(w.Body)
				if err != nil {
					t.Fatal(err)
				}
				body, err := io.ReadAll(z)
				z.Close()
				if err != nil || !bytes.Equal(body, plain.Body.Bytes()) {
					t.Fatalf("gzip round trip failed: %v", err)
				}
				if w.Header().Get("Vary") != "Accept-Encoding" || plain.Header().Get("Vary") != "Accept-Encoding" {
					t.Fatal("both representations must vary on Accept-Encoding")
				}
			}
			for _, accept := range []string{"br", "gzip;q=0, *", "gzip;q=0.000", "notgzip"} {
				if request("GET", accept).Header().Get("Content-Encoding") != "" {
					t.Errorf("unexpected compression for %q", accept)
				}
			}
			if request("POST", "gzip").Header().Get("Content-Encoding") != "" {
				t.Error("unexpected compression for POST")
			}
		})
	}
}
