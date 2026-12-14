package main

import (
	"context"
	"path/filepath"
	"testing"
)

// Both servers have a session with the same name, each pointing at its own
// rollout. Only the session's own socket says which conversation it runs.
func TestCodexResolveSessionSocket(t *testing.T) {
	home := t.TempDir()
	ownID, otherID := "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
	ownHome, otherHome := filepath.Join(home, "own-codex"), filepath.Join(home, "other-codex")
	writeRollout(t, ownHome, ownID, ownID)
	writeRollout(t, otherHome, otherID, otherID)
	bin, log := fakeTmux(t, `case "$*" in
 "-L secondary show-environment -t same CODEX_SESSION_ID") echo CODEX_SESSION_ID=`+ownID+`;;
 "-L secondary show-environment -t same CODEX_HOME") echo CODEX_HOME=`+ownHome+`;;
 "show-environment -t same CODEX_SESSION_ID") echo CODEX_SESSION_ID=`+otherID+`;;
 "show-environment -t same CODEX_HOME") echo CODEX_HOME=`+otherHome+`;;
 *) exit 1;;
 esac`)
	s := testServer(t, config{homeDir: home, tmuxBin: bin})
	for _, c := range []struct{ socket, id, home string }{{"secondary", ownID, ownHome}, {"", otherID, otherHome}} {
		se := sessionInfo{ID: "deck-id", Tool: "codex", TmuxSocket: c.socket, TmuxSession: "same"}
		res, err := s.resolveCodex(context.Background(), se)
		if err != nil || res.SessionID != c.id || res.Home != c.home || res.Source != "tmux" {
			t.Fatalf("socket %q: %+v %v\ntmux:\n%s", c.socket, res, err, mustRead(t, log))
		}
	}
}
