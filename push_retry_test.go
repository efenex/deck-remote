package main

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	webpush "github.com/SherClockHolmes/webpush-go"
)

// fakeApple stands in for the push service: it answers with codes in turn, the
// last one for good, and counts the requests per device.
type fakeApple struct {
	*httptest.Server
	mu    sync.Mutex
	codes map[string][]int
	hits  map[string]int
	hook  func(path string)
}

func newFakeApple(t *testing.T) *fakeApple {
	f := &fakeApple{codes: map[string][]int{}, hits: map[string]int{}}
	f.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		f.hits[r.URL.Path]++
		code := 201
		if c := f.codes[r.URL.Path]; len(c) > 0 {
			code = c[0]
			if len(c) > 1 {
				f.codes[r.URL.Path] = c[1:]
			}
		}
		hook := f.hook
		f.mu.Unlock()
		if hook != nil {
			hook(r.URL.Path)
		}
		w.WriteHeader(code)
		if code >= 400 {
			_, _ = w.Write([]byte(`{"reason":"Stand-in"}`))
		}
	}))
	t.Cleanup(f.Close)
	return f
}

func (f *fakeApple) count(path string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.hits[path]
}

func testSub(t *testing.T, endpoint string) *webpush.Subscription {
	t.Helper()
	key, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return &webpush.Subscription{Endpoint: endpoint, Keys: webpush.Keys{
		P256dh: base64.RawURLEncoding.EncodeToString(key.PublicKey().Bytes()),
		Auth:   base64.RawURLEncoding.EncodeToString(make([]byte, 16)),
	}}
}

type retryRig struct {
	*promptRig
	apple *fakeApple
	now   time.Time
	logs  *bytes.Buffer
}

func newRetryRig(t *testing.T, codes ...int) *retryRig {
	return retryRigFor(t, "claude", codes...)
}

func retryRigFor(t *testing.T, tool string, codes ...int) *retryRig {
	r := &retryRig{promptRig: newPromptRig(t, tool), apple: newFakeApple(t), logs: &bytes.Buffer{}}
	r.apple.codes["/a"] = codes
	log.SetOutput(r.logs)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
	r.s.push.addSub(testSub(t, r.apple.URL+"/a"))
	r.sweep()
	return r
}

// show makes the first attempt; the test's clock starts right after it.
func (r *retryRig) show(pane string) { r.promptRig.show(pane); r.now = time.Now() }

// later moves the clock by d and makes whatever is due.
func (r *retryRig) later(d time.Duration) {
	r.now = r.now.Add(d)
	r.s.retryPushes(context.Background(), func() time.Time { return r.now })
}

func (r *retryRig) restart() {
	r.t.Helper()
	pm, err := newPushManager(r.se.Path, "")
	if err != nil {
		r.t.Fatal(err)
	}
	r.s.push, r.s.attn, r.seen = pm, newAttentionCache(), map[string]*sessWatch{}
	if err := r.s.initAttention(r.se.Path, time.Now()); err != nil {
		r.t.Fatal(err)
	}
}

func (r *retryRig) want(hits int, why string) {
	r.t.Helper()
	if got := r.apple.count("/a"); got != hits {
		r.t.Fatalf("%s: %d sends, want %d\n%s", why, got, hits, r.logs)
	}
}

func (r *retryRig) lost() int { return strings.Count(r.logs.String(), "push: not delivered") }

func TestRetryUntilDeliveredOnce(t *testing.T) {
	r := newRetryRig(t, 503, 503, 201)
	r.show(claudeDialog)
	r.want(1, "first attempt")
	r.later(9 * time.Second)
	r.want(1, "before the first pause is over")
	r.later(time.Second)
	r.want(2, "after 10 s")
	r.later(29 * time.Second)
	r.want(2, "the second pause is longer")
	r.later(time.Second)
	r.want(3, "after 30 s more")
	for range 5 {
		r.later(10 * time.Minute)
	}
	r.restart()
	r.later(time.Hour)
	r.want(3, "never again after a success, also after a restart")
	if r.lost() != 0 {
		t.Fatalf("a delivered notification is logged as lost:\n%s", r.logs)
	}
	if r.probe().Pending != true {
		t.Fatal("a retry answered the prompt")
	}
}

func TestRetryGivesUpAndLogsOnce(t *testing.T) {
	r := newRetryRig(t, 503)
	r.show(claudeDialog)
	for range 10 {
		r.later(10 * time.Minute)
	}
	r.want(1+len(pushPauses), "a few times, then no more")
	r.restart()
	r.later(time.Hour)
	r.want(1+len(pushPauses), "a restart does not start over")
	if r.lost() != 1 || strings.Contains(r.logs.String(), "non-2xx") {
		t.Fatalf("want one final line:\n%s", r.logs)
	}
	if strings.Contains(r.logs.String(), "/a") {
		t.Fatalf("subscription address in the log:\n%s", r.logs)
	}
}

func TestRetryAfterRestart(t *testing.T) {
	r := newRetryRig(t, 503, 201)
	r.show(claudeDialog)
	if b := mustRead(t, filepath.Join(r.se.Path, "deck-remote-push-retry.json")); strings.Contains(b, r.apple.URL) {
		t.Fatal("subscription address in the queue file")
	}
	r.restart()
	r.later(10 * time.Second)
	r.want(2, "the queue survives a restart")
}

// Must-fail: no notification for a prompt that is dealt with, whatever the card on disk says.
func TestRetryNeverForClosedPrompt(t *testing.T) {
	for _, mode := range []string{"answered", "answeredWhileDown", "replaced", "sameAgain", "unreadable", "unreadableAfterRestart", "unlisted"} {
		t.Run(mode, func(t *testing.T) {
			r := newRetryRig(t, 503, 201)
			r.show(claudeDialog)
			r.want(1, "first attempt")
			first := r.cards()[0].ID
			switch mode {
			case "answered": // no sweep has seen it yet
				r.write("pane", composer(t))
			case "answeredWhileDown":
				r.write("pane", composer(t))
				r.restart()
			case "replaced":
				r.write("pane", dialogWithCommand("echo other"))
			case "sameAgain": // same text, same attention ID, another prompt
				r.write("pane", composer(t))
				r.probe()
				r.write("pane", claudeDialog)
			case "unreadable":
				r.write("pane", " \n")
			case "unreadableAfterRestart":
				r.write("pane", " \n")
				r.restart()
			case "unlisted":
				r.unlist()
			}
			r.later(10 * time.Second)
			r.want(1, mode)
			if strings.HasPrefix(mode, "answered") && r.lost() != 1 {
				t.Fatal("a closed prompt stays in the queue")
			}
			for range 6 {
				r.later(10 * time.Minute)
			}
			r.want(1, mode+", every later round")
			if r.lost() != 1 || !strings.Contains(r.logs.String(), "notification="+first) {
				t.Fatalf("want one line for the lost notification:\n%s", r.logs)
			}
		})
	}
}

// A prompt hidden for a moment (unreadable) is tried again once it is readable.
func TestRetryWaitsOutUnreadablePane(t *testing.T) {
	r := newRetryRig(t, 503, 201)
	r.show(claudeDialog)
	r.write("pane", " \n")
	r.later(10 * time.Second)
	r.want(1, "unreadable")
	r.write("pane", claudeDialog)
	r.later(30 * time.Second)
	r.want(2, "readable again")
}

func TestRetryPerDevice(t *testing.T) {
	r := newRetryRig(t, 503, 201)
	r.s.push.addSub(testSub(t, r.apple.URL+"/b")) // same host, delivered at once
	r.apple.codes["/c"] = []int{410}
	r.s.push.addSub(testSub(t, r.apple.URL+"/c"))
	r.show(claudeDialog)
	for range 4 {
		r.later(10 * time.Minute)
	}
	r.want(2, "failed device")
	if b, c := r.apple.count("/b"), r.apple.count("/c"); b != 1 || c != 1 {
		t.Fatalf("delivered device got %d, gone device got %d; want 1 and 1", b, c)
	}
	if len(r.s.push.subs) != 2 || r.lost() != 1 {
		t.Fatalf("gone device kept, or not logged once: %d subs\n%s", len(r.s.push.subs), r.logs)
	}
}

// The prompt closes while the first device's attempt is running.
func TestRetryClosesBetweenDevices(t *testing.T) {
	r := newRetryRig(t, 503)
	r.apple.codes["/b"] = []int{503}
	r.s.push.addSub(testSub(t, r.apple.URL+"/b"))
	r.show(claudeDialog)
	r.apple.hook = func(string) { r.write("pane", composer(t)) }
	r.later(10 * time.Second)
	if a, b := r.apple.count("/a"), r.apple.count("/b"); a+b != 3 {
		t.Fatalf("%d + %d sends, want 3: the second device's retry came after the answer", a, b)
	}
}

// The same for the first round: one device is slow, and the prompt is answered meanwhile.
func TestFirstRoundStopsWhenAnswered(t *testing.T) {
	for _, slow := range []bool{true, false} {
		r := newRetryRig(t, 201)
		if slow {
			old := firstRoundMax
			firstRoundMax = 0
			defer func() { firstRoundMax = old }()
		}
		r.s.push.addSub(testSub(t, r.apple.URL+"/b"))
		r.apple.hook = func(string) {
			if r.write("pane", composer(t)); !slow { // the card itself is closed already
				r.s.push.resolve(r.se.ID, 1, map[string]bool{r.cards()[0].PromptID: true}, nil)
			}
		}
		r.show(claudeDialog)
		r.later(0)
		if a, b := r.apple.count("/a"), r.apple.count("/b"); a+b != 1 {
			t.Fatalf("slow %v: %d + %d sends, want 1", slow, a, b)
		}
		firstRoundMax = 2 * time.Second
	}
}

// A slow first device only delays the second one.
func TestFirstRoundSlowDeviceDelays(t *testing.T) {
	old := firstRoundMax
	firstRoundMax = 0
	defer func() { firstRoundMax = old }()
	r := newRetryRig(t, 201)
	r.s.push.addSub(testSub(t, r.apple.URL+"/b"))
	r.show(claudeDialog)
	r.later(0)
	r.later(time.Hour)
	if a, b := r.apple.count("/a"), r.apple.count("/b"); a != 1 || b != 1 {
		t.Fatalf("%d and %d sends, want one each", a, b)
	}
}

func TestRetryStopsAtShutdown(t *testing.T) {
	r := newRetryRig(t, 503, 201)
	r.show(claudeDialog)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	r.s.retryPushes(ctx, func() time.Time { return r.now.Add(time.Hour) })
	r.restart()
	if len(r.s.push.retries) != 1 || r.s.push.retries[0].Tries != 1 {
		t.Fatalf("the shutdown used up an attempt: %+v", r.s.push.retries)
	}
	r.later(10 * time.Second)
	r.want(2, "after the restart")
}

// Dialogs without recognisable edges share one prompt ID; the text tells them apart.
func TestUnanchoredReplacementIsAnotherPrompt(t *testing.T) {
	r := newRetryRig(t, 503, 201)
	calls := r.keys()
	loose := func(cmd string) string {
		return strings.Replace(strings.Replace(dialogWithCommand(cmd), " Bash command", " Tool", 1), " Esc to cancel · Tab to amend\n", "", 1)
	}
	r.show(loose("echo A"))
	if n := r.s.push.listNotifs(1, ""); len(n) != 1 || !n[0].Unanchored {
		t.Fatalf("fixture: %+v", n)
	}
	r.wantCard(0, "open", "", "A")
	r.write("pane", loose("rm -rf /srv/other"))
	r.later(10 * time.Second)
	r.want(1, "A was replaced")
	r.wantCard(0, "unconfirmed", "", "A was replaced")
	if code := r.respond(r.probe().ID, "approve-once"); code != 409 {
		t.Fatalf("approve B without its edges: HTTP %d", code)
	}
	if b, _ := os.ReadFile(calls); len(b) != 0 {
		t.Fatalf("keys for B: %s", b)
	}
	r.write("pane", composer(t))
	r.sweep()
	r.wantCard(0, "closed", "", "nobody here answered A")
}

func TestRetryRespectsPhone(t *testing.T) {
	for _, mode := range []string{"quiet", "off", "focused"} {
		t.Run(mode, func(t *testing.T) {
			r := newRetryRig(t, 503, 201)
			r.show(claudeDialog)
			switch mode {
			case "quiet":
				m := time.Now().Hour()*60 + time.Now().Minute()
				r.s.push.setPrefs(pushPrefs{Approve: true, QuietOn: true, QuietStart: (m + 1430) % 1440, QuietEnd: (m + 10) % 1440})
			case "off":
				r.s.push.setPrefs(pushPrefs{})
			case "focused":
				r.s.push.setFocus(true)
			}
			r.later(10 * time.Second)
			r.want(1, mode)
		})
	}
}

// A sweep and the retry loop must not both hold the same attempt.
func TestRetryNotWhileFirstAttemptRuns(t *testing.T) {
	r := newRetryRig(t, 503)
	r.apple.hook = func(string) {
		r.apple.mu.Lock()
		r.apple.hook = nil
		r.apple.mu.Unlock()
		if due := r.s.push.dueRetries(time.Now().Add(time.Hour)); len(due) != 0 {
			t.Error("the running attempt is due as well")
		}
	}
	r.show(claudeDialog)
	r.want(1, "first attempt")
}

func TestTransportErrorHidesEndpoint(t *testing.T) {
	r := newRetryRig(t)
	r.s.push.subs = map[string]*webpush.Subscription{}
	r.s.push.addSub(testSub(t, "http://127.0.0.1:1/device-secret"))
	res := r.s.push.sendTo(pushPayload{Title: "t", Body: "b", Kind: "test"})
	r.show(claudeDialog)
	for range 6 {
		r.later(10 * time.Minute)
	}
	out, _ := json.Marshal(res)
	if all := r.logs.String() + string(out); !strings.Contains(all, "refused") || strings.Contains(all, "device-secret") {
		t.Fatalf("want the error without the address:\n%s", all)
	}
}

// keys gives the rig an agent-deck whose Enter answers the prompt, and returns
// the log of everything it was asked to do.
func (r *retryRig) keys() string {
	r.t.Helper()
	r.write("answered", composer(r.t))
	bin, calls := fakeTmux(r.t, `case "$*" in *--enter*) cp "$PROMPT_DIR/answered" "$PROMPT_DIR/pane";; esac
exit 0`)
	r.s.cfg.bin = bin
	return calls
}

func (r *retryRig) respond(attention, action string) int {
	body, _ := json.Marshal(attentionResponseRequest{SessionID: r.se.ID, AttentionID: attention, Action: action})
	w := httptest.NewRecorder()
	r.s.handleAttentionRespond(w, httptest.NewRequest("POST", "/", bytes.NewReader(body)))
	return w.Code
}

// Must-pass: a notification that came at the second try is approved like any other.
func TestApproveAfterSecondTry(t *testing.T) {
	r := newRetryRig(t, 503, 201)
	calls := r.keys()
	r.show(claudeDialog)
	card := r.cards()[0]
	r.later(10 * time.Second)
	r.want(2, "second try")
	if b, _ := os.ReadFile(calls); len(b) != 0 {
		t.Fatalf("a retry sent keys: %s", b)
	}
	if code := r.respond(card.AttentionID, "approve-once"); code != 200 {
		t.Fatalf("approve: HTTP %d", code)
	}
	if got := mustLines(t, calls); len(got) != 2 || !strings.Contains(got[0], "--text 1") || !strings.Contains(got[1], "--enter") {
		t.Fatalf("want 1 then Enter, got %q", got)
	}
	r.wantCard(0, "closed", closedByPhone, "approved")
	r.later(time.Hour)
	r.want(2, "after the answer")
}

func TestDeclineAfterSecondTry(t *testing.T) {
	r := retryRigFor(t, "opencode", 503, 201)
	oc := fakeOpencode{sessions: []ocSession{mkOcSession("ses_b", r.se.Path, time.Unix(100, 0))}}
	h := oc.handler(t)
	declined := false
	r.s.oc.http.Transport = fixtureTransport{http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if strings.HasSuffix(req.URL.Path, "/permission/per_1/reply") {
			b := new(bytes.Buffer)
			_, _ = b.ReadFrom(req.Body)
			declined = strings.Contains(b.String(), `"reject"`)
			oc.perms = nil
			w.WriteHeader(204)
			return
		}
		h.ServeHTTP(w, req)
	})}
	r.sweep()
	oc.perms = []ocPermission{{ID: "per_1", Action: "edit", Resources: []string{"a.go"}}}
	r.show(composer(t))
	if got := r.s.push.listNotifs(1, "")[0].Body; got != promptBody(kindEdit) {
		t.Fatalf("body %q", got)
	}
	r.later(10 * time.Second)
	r.want(2, "second try")
	if declined {
		t.Fatal("a retry answered")
	}
	if code := r.respond("per_1", "decline"); code != 200 || !declined {
		t.Fatalf("decline: HTTP %d, sent %v", code, declined)
	}
	r.wantCard(0, "closed", closedByPhone, "declined")
}

// Must-fail: the card of a prompt that is gone or replaced approves nothing.
func TestOldCardApprovesNothing(t *testing.T) {
	for name, pane := range map[string]string{"gone": composer(t), "replaced": dialogWithCommand("echo other"), "unreadable": " \n"} {
		t.Run(name, func(t *testing.T) {
			r := newRetryRig(t, 503, 201)
			calls := r.keys()
			r.show(claudeDialog)
			card := r.cards()[0]
			r.write("pane", pane)
			r.later(10 * time.Second)
			if code := r.respond(card.AttentionID, "approve-once"); code != http.StatusConflict {
				t.Fatalf("HTTP %d, want 409", code)
			}
			if b, _ := os.ReadFile(calls); len(b) != 0 {
				t.Fatalf("keys sent: %s", b)
			}
		})
	}
}

// A damaged queue file must not stop the service, nor park an entry for good.
func TestRetryFileWithWrongNumbers(t *testing.T) {
	for name, numbers := range map[string]string{
		"negative tries": `"tries":-7,"next":0`,
		"smallest tries": `"tries":-9223372036854775808,"next":0`,
		"many tries":     `"tries":99,"next":0`,
		"largest tries":  `"tries":9223372036854775807,"next":0`,
		"too large":      `"tries":99999999999999999999,"next":0`,
		"far future":     `"tries":1,"next":9223372036854775807`,
		"before time":    `"tries":1,"next":-9223372036854775808`,
	} {
		t.Run(name, func(t *testing.T) {
			r := newRetryRig(t, 503)
			r.show(claudeDialog)
			r.write("deck-remote-push-retry.json", `[null,{"notif":"`+r.cards()[0].ID+`","sub":"`+subKey(r.apple.URL+"/a")+`",`+numbers+`}]`)
			r.restart()
			for range 8 {
				r.later(10 * time.Minute)
			}
			if got := r.apple.count("/a"); got > 2+len(pushPauses) || name != "too large" && got < 2 {
				t.Fatalf("%d sends", got)
			}
			if len(r.s.push.retries) != 0 {
				t.Fatalf("still queued: %+v", r.s.push.retries[0])
			}
		})
	}
}
