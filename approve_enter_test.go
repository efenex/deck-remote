package main

import (
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// approveKeys taps Approve over the real handler while the fake Claude reacts to each key with
// script ($1 is "text" or "enter"), and returns the keys that were sent.
func approveKeys(t *testing.T, r *promptRig, script string) (keys []string, res attentionResponseResult) {
	t.Helper()
	old := approveWait
	approveWait = 20 * time.Millisecond
	defer func() { approveWait = old }()
	bin, log := fakeTmux(t, `cd "$PROMPT_DIR" || exit 1
case "$*" in *--enter*) k=enter;; *) k=text;; esac
`+script)
	r.s.cfg.bin = bin
	body, _ := json.Marshal(attentionResponseRequest{SessionID: r.se.ID, AttentionID: r.probe().ID, Action: "approve-once"})
	w := httptest.NewRecorder()
	r.s.handleAttentionRespond(w, httptest.NewRequest("POST", "/", strings.NewReader(string(body))))
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &res) != nil {
		t.Fatalf("HTTP %d %s", w.Code, w.Body)
	}
	b, _ := os.ReadFile(log)
	return strings.Split(strings.TrimSpace(string(b)), "\n"), res
}

func TestApproveSendsNothingBlind(t *testing.T) {
	const identical, other = "", "echo B"
	transcript := func(r *promptRig) string {
		return filepath.Join(claudeConfigDir(), "projects", convertToClaudeDirName(r.se.Path), "cid.jsonl")
	}
	for name, c := range map[string]struct {
		enter   bool // the --approve-enter variant
		next    string
		script  string
		want    int
		cleared bool
	}{
		// "1" answers and another prompt is up at once: an Enter would approve it unseen.
		"default, other prompt next":     {false, other, `cp next pane`, 1, false},
		"default, identical prompt next": {false, identical, `true`, 1, false},
		"default, answered":              {false, "idle", `cp next pane`, 1, true},
		"enter, other prompt next":       {true, other, `cp next pane`, 1, false},
		"enter, answered":                {true, "idle", `cp next pane`, 1, true},
		// The same rows, but Claude wrote the first answer down: this is the next request.
		"enter, identical prompt next": {true, identical, `test $k = text && echo '{}' >> "$TRANSCRIPT"; true`, 1, false},
		// The same dialog under a new line of conversation.
		"enter, identical dialog lower": {true, identical, `test $k = text && { echo '⏺ Bash(x)'; cat pane; } > p2 && mv p2 pane; true`, 1, false},
		"enter, no transcript":          {true, identical, `rm -f "$TRANSCRIPT"; true`, 1, false},
		// "1" only marked the choice; the request really is still waiting.
		"enter, still waiting": {true, "idle", `test $k = enter && cp next pane; true`, 2, true},
	} {
		t.Run(name, func(t *testing.T) {
			r, _ := confirmRig(t, "claude")
			r.s.cfg.approveEnter = c.enter
			t.Setenv("TRANSCRIPT", transcript(r))
			r.show(dialogWithCommand("echo A"))
			switch c.next {
			case identical:
			case "idle":
				r.write("next", composer(t))
			default:
				r.write("next", dialogWithCommand(c.next))
			}
			keys, res := approveKeys(t, r, c.script)
			if len(keys) != c.want || !strings.Contains(keys[0], "--text 1 ") {
				t.Fatalf("keys %q, want %d", keys, c.want)
			}
			if res.Cleared != c.cleared || (res.Reason == "") != c.cleared {
				t.Fatalf("cleared %v, reason %q", res.Cleared, res.Reason)
			}
		})
	}
}

// Two taps at once must not become two keys: the second could answer the next request.
func TestApproveOneTapAtATime(t *testing.T) {
	r, _ := confirmRig(t, "claude")
	r.show(claudeDialog)
	askRunning.Store(r.se.ID, true)
	defer askRunning.Delete(r.se.ID)
	if a, b, sent := r.approveBoth(r.probe().ID); a != 409 || b != 409 || sent != "" {
		t.Fatalf("HTTP %d %d, keys %q", a, b, sent)
	}
}
