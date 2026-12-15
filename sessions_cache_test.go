package main

import (
	"context"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

func TestSessionsServedStaleWhileRevalidate(t *testing.T) {
	synctest.Test(t, testSessionsServedStaleWhileRevalidate)
}

func testSessionsServedStaleWhileRevalidate(t *testing.T) {
	s := testServer(t, config{token: "t", homeDir: t.TempDir()})
	var calls atomic.Int32
	slow := make(chan struct{})
	defer close(slow) // release any blocked builds even on Fatal
	s.sessBuild = func(ctx context.Context, all bool) ([]byte, string, error) {
		n := calls.Add(1)
		if n > 1 {
			<-slow // every rebuild after the first is slow
		}
		return []byte(`{"sessions":[],"n":` + string(rune('0'+n)) + `}`), "build;dur=1", nil
	}
	get := func() *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		s.handleSessions(w, httptest.NewRequest("GET", "/api/rc/sessions", nil))
		return w
	}
	if w := get(); w.Header().Get("X-Sessions-Cache") != "miss" || w.Code != 200 {
		t.Fatalf("cold request must build: %d %s", w.Code, w.Header().Get("X-Sessions-Cache"))
	}
	if w := get(); w.Header().Get("X-Sessions-Cache") != "hit" || calls.Load() != 1 {
		t.Fatalf("fresh request must not rebuild: %s calls=%d", w.Header().Get("X-Sessions-Cache"), calls.Load())
	}
	// Advance virtual time to expiry. Both requests should exhaust exactly
	// one grace period while the same rebuild is blocked.
	time.Sleep(sessionsFresh)
	for range 2 {
		start := time.Now()
		w := get()
		if state, elapsed := w.Header().Get("X-Sessions-Cache"), time.Since(start); state != "stale" || elapsed != sessionsGrace {
			t.Fatalf("want stale after %v, got %s after %v", sessionsGrace, state, elapsed)
		}
		if w.Body.String() != `{"sessions":[],"n":1}` {
			t.Fatalf("stale body: %s", w.Body.String())
		}
	}
	if calls.Load() != 2 {
		t.Fatalf("rebuilds must be single-flight, got %d builds", calls.Load())
	}
	slow <- struct{}{}
	synctest.Wait() // let the builder publish before the next request
	if w := get(); w.Header().Get("X-Sessions-Cache") != "hit" || w.Body.String() != `{"sessions":[],"n":2}` {
		t.Fatalf("want refreshed hit, got %s %s", w.Header().Get("X-Sessions-Cache"), w.Body.String())
	}
}

func TestRefreshSessionsReusesJustPublished(t *testing.T) {
	s := testServer(t, config{token: "t", homeDir: t.TempDir()})
	builds := 0
	s.sessBuild = func(context.Context, bool) ([]byte, string, error) {
		builds++
		return []byte("{}"), "", nil
	}
	// A rebuild published and cleared its flight after handleSessions read a stale entry.
	const key = "default|false"
	s.sess.m[key] = &sessionsEntry{body: []byte("{}"), at: time.Now()}
	<-s.refreshSessions(key, "default", false)
	if builds != 0 {
		t.Fatalf("rebuilt an entry published after the caller's lookup: %d builds", builds)
	}
}
