package main

import (
	"context"
	"path/filepath"
	"testing"
)

// Both servers have a session with the same name and a valid transcript.
// Only the named socket knows which conversation the pane is showing.
func TestClaudeReplySessionSocket(t *testing.T) {
	s, se, _ := observationFixture(t, "claude")
	dir := filepath.Join(claudeConfigDir(), "projects", convertToClaudeDirName(se.Path))
	writeTranscript(t, dir, "own", assistantLine("2026-01-02T03:04:05Z", "own reply"), mustRead(t, "testdata/claude/askq-pending.jsonl"))
	se.TmuxSocket, se.TmuxSession = "secondary", "same"
	bin, log := fakeTmux(t, `case "$*" in
 "-L secondary show-environment -t same CLAUDE_SESSION_ID") echo CLAUDE_SESSION_ID=own;;
 "show-environment -t same CLAUDE_SESSION_ID") echo CLAUDE_SESSION_ID=cid;;
 *) exit 1;;
 esac`)
	s.cfg.tmuxBin = bin
	snap, err := s.snapshot(context.Background(), se, askFixturePane(t), true)
	if err != nil || snap.LastReply != "own reply" || snap.Attention.ReadOnly || len(snap.Attention.Questions) != 3 {
		t.Fatalf("reply=%q questions=%d err=%v tmux=%q", snap.LastReply, len(snap.Attention.Questions), err, mustRead(t, log))
	}
	if s.execTmux.Load() != 1 || s.execAdeck.Load() != 0 || s.replies.read(se.ID).envID != "own" {
		t.Fatal("wrong cached ID or unexpected exec")
	}
}

// The default socket (every session from the CLI list) must stay on the
// default server: no -L, so the named server's same-named session is unread.
func TestClaudeReplyDefaultSocket(t *testing.T) {
	s, se, _ := observationFixture(t, "claude")
	dir := filepath.Join(claudeConfigDir(), "projects", convertToClaudeDirName(se.Path))
	writeTranscript(t, dir, "own", assistantLine("2026-01-02T03:04:05Z", "own reply"), mustRead(t, "testdata/claude/askq-pending.jsonl"))
	se.TmuxSocket, se.TmuxSession = "", "same"
	bin, log := fakeTmux(t, `case "$*" in
 "show-environment -t same CLAUDE_SESSION_ID") echo CLAUDE_SESSION_ID=own;;
 "-L "*) echo CLAUDE_SESSION_ID=cid;;
 *) exit 1;;
 esac`)
	s.cfg.tmuxBin = bin
	snap, err := s.snapshot(context.Background(), se, askFixturePane(t), true)
	if err != nil || snap.LastReply != "own reply" || mustRead(t, log) != "show-environment -t same CLAUDE_SESSION_ID\n" {
		t.Fatalf("reply=%q err=%v tmux=%q", snap.LastReply, err, mustRead(t, log))
	}
	if s.execTmux.Load() != 1 || s.execAdeck.Load() != 0 || s.replies.read(se.ID).envID != "own" {
		t.Fatal("wrong cached ID or unexpected exec")
	}
}
