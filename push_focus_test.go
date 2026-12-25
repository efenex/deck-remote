package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func (r *retryRig) presence(endpoint string, focused bool) {
	r.t.Helper()
	b, _ := json.Marshal(map[string]any{"focused": focused, "endpoint": endpoint})
	w := httptest.NewRecorder()
	r.s.handlePushPresence(w, httptest.NewRequest(http.MethodPost, "/api/rc/push/presence", strings.NewReader(string(b))))
	if w.Code != http.StatusNoContent {
		r.t.Fatalf("presence: %d", w.Code)
	}
}

// The app in front on a laptop holds back the laptop's own notice only, and only while it is there.
func TestFocusHoldsBackOnlyThatDevice(t *testing.T) {
	r := newRetryRig(t, 201)
	laptop := r.apple.URL + "/laptop"
	r.s.push.addSub(testSub(t, laptop))
	r.presence(laptop, true)
	r.show(claudeDialog)
	r.want(1, "the phone")
	if n := r.apple.count("/laptop"); n != 0 {
		t.Fatalf("the laptop in front got %d", n)
	}
	r.later(20 * time.Second)
	if n := r.apple.count("/laptop"); n != 0 {
		t.Fatalf("still in front, got %d", n)
	}
	r.later(11 * time.Second)
	if n := r.apple.count("/laptop"); n != 1 {
		t.Fatalf("left alone with the prompt still open: %d sends\n%s", n, r.logs)
	}
	r.later(10 * time.Minute)
	r.want(1, "never twice")
}

// Answered while the app was in front: no notice afterwards.
func TestFocusThenAnswered(t *testing.T) {
	r := newRetryRig(t, 201)
	r.presence(r.apple.URL+"/a", true)
	r.show(claudeDialog)
	r.write("pane", composer(t))
	r.sweep()
	r.later(31 * time.Second)
	r.want(0, "the prompt is gone")
	if n := len(r.s.push.retries); n != 0 {
		t.Fatalf("%d left in the queue", n)
	}
}

// A browser that gets no notices itself holds nothing back.
func TestFocusOfAnUnsubscribedBrowser(t *testing.T) {
	r := newRetryRig(t, 201)
	r.presence("", true)
	r.presence("https://push.example/unknown", true)
	r.show(claudeDialog)
	r.want(1, "the phone")
}
