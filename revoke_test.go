package main

import (
	"bufio"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func deviceReq(h http.Handler, method, path, tok, body string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	r.RemoteAddr = "127.0.0.1:1"
	r.Header.Set("Authorization", "Bearer "+tok)
	r.Header.Set("Tailscale-User-Login", "op@example.com")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

func subJSON(name string) string {
	return `{"endpoint":"https://push.example/` + name + `","keys":{"p256dh":"x","auth":"y"}}`
}

// One device has everything open that a phone can have open. Revoke must end it all, and
// must leave the other device alone.
func TestRevokeEndsWhatIsOpen(t *testing.T) {
	typed := make(chan string, 10)
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/events/") {
			fmt.Fprint(w, "data: menu\n\n")
			w.(http.Flusher).Flush()
			<-r.Context().Done()
			return
		}
		c, rw, _ := w.(http.Hijacker).Hijack()
		fmt.Fprint(c, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n")
		defer c.Close()
		for {
			l, err := rw.ReadString('\n')
			if err != nil {
				return
			}
			typed <- strings.TrimSpace(l)
			fmt.Fprint(c, l)
		}
	}))
	t.Cleanup(up.Close) // after the connections below are closed
	u, _ := url.Parse(up.URL)
	home := t.TempDir()
	t.Setenv("DECK_REMOTE_STATE_DIR", home)
	root := t.TempDir()
	mustWrite(t, filepath.Join(root, "journal.jsonl"), "{}\n")
	ov := filepath.Join(home, "overview.json")
	mustWrite(t, ov, `{"waiting":[]}`)
	s := newServer(config{token: "shared", homeDir: home, profile: "default", towerOperator: "op@example.com", towerRoot: root, towerOverview: ov, bin: "/nonexistent"}, u)
	s.towerExec = (&stubRunner{logOut: "line\nmore\n"}).exec
	pm, err := newPushManager(home, "")
	if err != nil {
		t.Fatal(err)
	}
	s.push = pm
	lost, lostTok, _ := s.tokens.mint("iphone", "act", "run:ro")
	_, keptTok, _ := s.tokens.mint("ipad", "act", "run:ro")
	h := s.routes()
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)

	stream := func(tok, path string) *bufio.Reader {
		t.Helper()
		req, _ := http.NewRequest("GET", srv.URL+path, nil)
		req.Header.Set("Authorization", "Bearer "+tok)
		req.Header.Set("Tailscale-User-Login", "op@example.com")
		res, err := http.DefaultClient.Do(req)
		if err != nil || res.StatusCode != 200 {
			t.Fatalf("%s: %v %v", path, res, err)
		}
		t.Cleanup(func() { res.Body.Close() })
		br := bufio.NewReader(res.Body)
		if _, err := br.ReadString('\n'); err != nil {
			t.Fatalf("%s: %v", path, err)
		}
		return br
	}
	terminal := func(tok string) (net.Conn, *bufio.Reader) {
		t.Helper()
		conn, err := net.Dial("tcp", srv.Listener.Addr().String())
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { conn.Close() })
		fmt.Fprintf(conn, "GET /ws/session/sess-a?ticket=%s HTTP/1.1\r\nHost: %s\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nTailscale-User-Login: op@example.com\r\n\r\n", wsTicketFor(t, h, tok, "sess-a"), srv.Listener.Addr())
		br := bufio.NewReader(conn)
		for {
			l, err := br.ReadString('\n')
			if err != nil {
				t.Fatal(err)
			}
			if l == "\r\n" {
				return conn, br
			}
		}
	}
	ended := func(br *bufio.Reader) bool {
		done := make(chan struct{})
		go func() { io.Copy(io.Discard, br); close(done) }()
		select {
		case <-done:
			return true
		case <-time.After(3 * time.Second):
			return false
		}
	}

	paths := []string{"/api/rc/events", "/events/menu", "/api/rc/tower/run/stream?ask=ask1&item=0&id=ask1:0:aaaaaaaa"}
	var open []*bufio.Reader
	for _, p := range paths {
		open = append(open, stream(lostTok, p))
	}
	lostTerm, lostRead := terminal(lostTok)
	keptTerm, keptRead := terminal(keptTok)
	keptEvents := stream(keptTok, "/api/rc/events")
	unused := wsTicketFor(t, h, lostTok, "sess-a")
	for tok, name := range map[string]string{lostTok: "lost", keptTok: "kept", "shared": "laptop"} {
		if w := deviceReq(h, "POST", "/api/rc/push/subscribe", tok, subJSON(name)); w.Code != 200 {
			t.Fatalf("subscribe %s: %d", name, w.Code)
		}
	}

	if w := deviceReq(h, "POST", "/api/rc/devices/revoke", "shared", `{"id":"`+lost.ID+`"}`); w.Code != 200 {
		t.Fatalf("revoke: %d %s", w.Code, w.Body)
	}
	for i, p := range paths {
		if !ended(open[i]) {
			t.Errorf("%s is still open after the revoke", p)
		}
	}
	io.WriteString(lostTerm, "typed-after-revoke\n")
	select {
	case l := <-typed:
		t.Errorf("the revoked terminal still types: %q", l)
	case <-time.After(300 * time.Millisecond):
	}
	if !ended(lostRead) {
		t.Error("the revoked terminal is still open")
	}
	if w := deviceReq(h, "GET", "/ws/session/sess-a?ticket="+unused, "", ""); w.Code == 200 {
		t.Error("a ticket from before the revoke opens a terminal")
	}

	io.WriteString(keptTerm, "still here\n")
	if l, err := keptRead.ReadString('\n'); err != nil || l != "still here\n" {
		t.Errorf("the other device's terminal: %q %v", l, err)
	}
	s.hub.publish(map[string]any{"type": "x"})
	for {
		l, err := keptEvents.ReadString('\n')
		if err != nil {
			t.Fatalf("the other device's events: %v", err)
		}
		if strings.HasPrefix(l, "data:") {
			break
		}
	}
	left := mustRead(t, filepath.Join(home, "deck-remote-subs.json"))
	if strings.Contains(left, "/lost") || !strings.Contains(left, "/kept") || !strings.Contains(left, "/laptop") || len(pm.subs) != 2 {
		t.Errorf("subscriptions after the revoke: %s", left)
	}
}

// Subscriptions from before devices were stored: a phone keeps its own by posting it again
// at start, the others end with the next revoke or after a while, also over a restart.
func TestOldSubscriptionsWithoutADevice(t *testing.T) {
	home := t.TempDir()
	t.Setenv("DECK_REMOTE_STATE_DIR", home)
	file := filepath.Join(home, "deck-remote-subs.json")
	mustWrite(t, file, "["+subJSON("mine")+","+subJSON("unknown")+"]")
	s := testServer(t, config{token: "shared", homeDir: home, bin: "/nonexistent"})
	load := func() {
		t.Helper()
		var err error
		if s.push, err = newPushManager(home, ""); err != nil {
			t.Fatal(err)
		}
	}
	load()
	if len(s.push.subs) != 2 {
		t.Fatal("the update alone must not silence a phone")
	}
	h := s.routes()
	_, tok, _ := s.tokens.mint("iphone")
	old, _, _ := s.tokens.mint("old")
	if w := deviceReq(h, "POST", "/api/rc/push/subscribe", tok, subJSON("mine")); w.Code != 200 {
		t.Fatal(w.Code)
	}
	load()
	if w := deviceReq(h, "POST", "/api/rc/devices/revoke", "shared", `{"id":"`+old.ID+`"}`); w.Code != 200 {
		t.Fatal(w.Code)
	}
	if left := mustRead(t, file); !strings.Contains(left, "/mine") || strings.Contains(left, "/unknown") {
		t.Fatalf("after a revoke: %s", left)
	}
	mustWrite(t, file, `[{"endpoint":"https://push.example/late","keys":{"p256dh":"x","auth":"y"},"until":1}]`)
	load()
	if b, _ := os.ReadFile(file); len(s.push.subs) != 0 || strings.Contains(string(b), "/late") {
		t.Fatalf("kept past its time: %s", b)
	}
}

// Two phones with the default name: a revoke by name must not end one and say ok.
func TestRevokeByNameOfTwoDevices(t *testing.T) {
	home := t.TempDir()
	t.Setenv("DECK_REMOTE_STATE_DIR", home)
	s := testServer(t, config{token: "shared", homeDir: home, bin: "/nonexistent"})
	a, tokA, _ := s.tokens.mint("iphone", "act")
	b, tokB, _ := s.tokens.mint("iphone", "act")
	h := s.routes()
	works := func(tok string) bool { return deviceReq(h, "GET", "/api/rc/devices/whoami", tok, "").Code == 200 }
	w := deviceReq(h, "POST", "/api/rc/devices/revoke", "shared", `{"name":"iphone"}`)
	if w.Code != 409 || !strings.Contains(w.Body.String(), a.ID) || !strings.Contains(w.Body.String(), b.ID) {
		t.Fatalf("HTTP %d %s, want 409 with both ids", w.Code, w.Body)
	}
	if !works(tokA) || !works(tokB) {
		t.Fatal("a refused revoke removed a device")
	}
	if w := deviceReq(h, "POST", "/api/rc/devices/revoke", "shared", `{"id":"`+a.ID+`"}`); w.Code != 200 || works(tokA) || !works(tokB) {
		t.Fatalf("revoke by id: HTTP %d", w.Code)
	}
	if w := deviceReq(h, "POST", "/api/rc/devices/revoke", "shared", `{"name":"iphone"}`); w.Code != 200 || works(tokB) {
		t.Fatalf("revoke by a name that is now unique: HTTP %d", w.Code)
	}
}
