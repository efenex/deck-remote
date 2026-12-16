package main

import (
	"encoding/json"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

// Two splits can have byte-identical dialogs. Switch the fake active pane
// between the adapter's reads, not just between the probe and the first read.
func TestPromptGuardSplitSwitch(t *testing.T) {
	for _, mode := range []string{"claude", "legacy", "codex"} {
		t.Run(mode, func(t *testing.T) {
			tool, pane := "claude", claudeDialog
			if mode == "codex" {
				tool, pane = mode, mustRead(t, obsDir+"codex.txt")
			}
			r, _ := confirmRig(t, tool)
			r.show(pane)
			p := r.probe()
			r.s.cfg.tmuxBin, _ = fakeTmux(t, `cd "$PROMPT_DIR" || exit 1
case "$1" in
 capture-pane) cat pane; echo '100 %2 2' > meta;;
 *) exit 1;; esac`)
			bin, log := fakeTmux(t, "exit 0")
			r.s.cfg.bin = bin
			body, _ := json.Marshal(attentionResponseRequest{SessionID: r.se.ID, AttentionID: p.ID, Action: "approve-once"})
			req := httptest.NewRequest("POST", "/", strings.NewReader(string(body)))
			w := httptest.NewRecorder()
			if mode == "legacy" {
				r.s.handleApprove(w, req)
			} else {
				r.s.handleAttentionRespond(w, req)
			}
			if w.Code < 400 {
				t.Fatal("guard accepted a different pane")
			}
			if b, err := os.ReadFile(log); err != nil && !os.IsNotExist(err) || len(b) != 0 {
				t.Fatal("attempted CLI delivery after split switch")
			}
			if r.cards()[0].ResolvedObs != 0 {
				t.Fatal("refusal retired the card")
			}
		})
	}
}
