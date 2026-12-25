package main

import (
	"context"
	"log"
	"net/http"
	"sync"
	"time"
)

// liveDevices holds what every device token has open right now: terminals, event streams,
// run streams, the proxied /events/, and requests that are still running. Revoking the
// device cancels all of it; the token check alone only stops the next request.
type liveDevices struct {
	mu   sync.Mutex
	next int
	open map[string]map[int]liveRequest // device-token id -> open requests
}

type liveRequest struct {
	cancel context.CancelFunc
	done   chan struct{}
}

// endWait bounds how long a revoke waits for what it cancelled.
const endWait = 2 * time.Second

func newLiveDevices() *liveDevices {
	return &liveDevices{open: map[string]map[int]liveRequest{}}
}

func (l *liveDevices) add(parent context.Context, device string) (context.Context, func()) {
	ctx, cancel := context.WithCancel(parent)
	l.mu.Lock()
	defer l.mu.Unlock()
	l.next++
	n := l.next
	if l.open[device] == nil {
		l.open[device] = map[int]liveRequest{}
	}
	req := liveRequest{cancel, make(chan struct{})}
	l.open[device][n] = req
	return ctx, func() {
		cancel()
		close(req.done)
		l.mu.Lock()
		defer l.mu.Unlock()
		if delete(l.open[device], n); len(l.open[device]) == 0 {
			delete(l.open, device)
		}
	}
}

// end cancels everything the device has open and waits until it has stopped, so that "ok" to
// a revoke means that no further key gets through.
func (l *liveDevices) end(device string) int {
	l.mu.Lock()
	var reqs []liveRequest
	for _, r := range l.open[device] {
		reqs = append(reqs, r)
	}
	l.mu.Unlock()
	for _, r := range reqs {
		r.cancel()
	}
	late := time.After(endWait)
	for i, r := range reqs {
		select {
		case <-r.done:
		case <-late:
			log.Printf("revoke: up to %d of %d open requests have not stopped yet", len(reqs)-i, len(reqs))
			return len(reqs)
		}
	}
	return len(reqs)
}

// serveDevice runs next for a device token until the token is revoked. It answers false,
// with nothing written, when the token is already gone: looking only after add leaves no
// moment at which a revoke misses the request.
func (s *server) serveDevice(device string, next http.Handler, w http.ResponseWriter, r *http.Request) bool {
	ctx, done := s.live.add(r.Context(), device)
	defer done()
	if _, ok := s.tokens.byID(device); !ok {
		return false
	}
	next.ServeHTTP(w, r.WithContext(ctx))
	return true
}
