package main

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"
)

// Pane capture. The old path shelled `agent-deck session output --pane
// --primary` — a full agent-deck startup per capture, per session, per 6s
// sweep (the bulk of the CLI polling burn). agent-deck itself just runs
// `tmux capture-pane -t <session>:^ -p -e -S -2000` under the hood
// (internal/tmux CapturePrimaryFullHistory), so we run the same tiny tmux
// client directly and keep the CLI only as a fallback for sessions we can't
// target (no tmux_session in the list, or a capture error agent-deck might
// recover from by reviving/resolving the session).

type paneCapture struct {
	text, key string
	sole      bool
}

func paneKey(socket, start, id string) string {
	if _, err := strconv.ParseUint(start, 10, 64); err != nil {
		return ""
	}
	if !strings.HasPrefix(id, "%") {
		return ""
	}
	if _, err := strconv.ParseUint(id[1:], 10, 64); err != nil {
		return ""
	}
	return "tmux:" + socket + ":" + start + ":" + id
}

// Keep the target and its contents together, at the same one-exec cost as
// agent-deck's primary-window capture. A server restart can reuse pane IDs.
func (s *server) tmuxCapturePane(ctx context.Context, socket, tmuxSession string) (paneCapture, error) {
	if tmuxSession == "" {
		return paneCapture{}, fmt.Errorf("no tmux session name")
	}
	target := tmuxSession + ":^"
	out, err := s.tmuxExec(ctx, socket, "display-message", "-p", "-t", target, "#{start_time} #{pane_id} #{window_panes}", ";", "capture-pane", "-t", target, "-p", "-e", "-S", "-2000")
	if err != nil {
		return paneCapture{}, fmt.Errorf("tmux capture-pane %s: %w", tmuxSession, err)
	}
	header, text, ok := strings.Cut(string(out), "\n")
	fields := strings.Fields(header)
	if ok && len(fields) == 3 {
		key := paneKey(socket, fields[0], fields[1])
		count, err := strconv.Atoi(fields[2])
		if key != "" && err == nil && count > 0 {
			return paneCapture{text: text, key: key, sole: count == 1}, nil
		}
	}
	return paneCapture{}, fmt.Errorf("missing tmux pane identity")
}

// tmuxSessionGone reports whether a capture error means the tmux session
// definitively does not exist (dead session / no server on the socket). Most
// tracked sessions are stopped at any given time; falling back to the CLI for
// them would re-spawn agent-deck per dead session per sweep — the exact churn
// this file removes — and the CLI cannot conjure a pane tmux says is gone.
func tmuxSessionGone(err error) bool {
	if err == nil {
		return false
	}
	msg := strings.ToLower(err.Error())
	for _, m := range []string{"can't find session", "session not found", "no server running", "error connecting to"} {
		if strings.Contains(msg, m) {
			return true
		}
	}
	return false
}

// captureFor captures the pane for an already-resolved session: tmux directly,
// agent-deck CLI as fallback for non-definitive failures only.
func (s *server) captureFor(ctx context.Context, se sessionInfo) (paneCapture, error) {
	if s.tmux.gone(se.TmuxSocket, se.TmuxSession) {
		// A recent list-panes did not list it: no exec, no CLI fallback.
		return paneCapture{}, fmt.Errorf("tmux capture-pane %s: can't find session (not in list-panes)", se.TmuxSession)
	}
	out, err := s.tmuxCapturePane(ctx, se.TmuxSocket, se.TmuxSession)
	if err == nil {
		s.tmux.touched(se.ID)
		return out, nil
	}
	if tmuxSessionGone(err) {
		s.tmux.touched(se.ID)
		return paneCapture{}, err
	}
	if errors.Is(err, errTmuxThrottled) {
		return paneCapture{}, err // budget or backoff: not a reason to spend an agent-deck exec instead
	}
	text, err := s.cliSessionPane(ctx, se.ID)
	return paneCapture{text: text}, err
}

func (s *server) paneFor(ctx context.Context, se sessionInfo) (string, error) {
	cap, err := s.captureFor(ctx, se)
	return cap.text, err
}

// OpenCode binds itself to a service session. CLI fallback text can show a
// prompt but has no pane identity with which to prove an idle screen.
func (c paneCapture) bind(info attentionInfo) attentionInfo {
	if info.pane == "" {
		info.pane, info.sole = c.key, c.sole
		if c.key == "" && !info.Pending {
			info.Unavailable = true
		}
	}
	return info
}

// Once the first guard read pins a target, a fallback or split switch must
// not redirect a later batch to another pane with an identical menu.
func (s *server) guardedPane(ctx context.Context, se sessionInfo, req *attentionResponseRequest) (string, error) {
	c, err := s.sessionCapture(ctx, se.ID)
	if err != nil {
		return "", err
	}
	if (req.pane != "" && req.pane != c.key) || (se.TmuxSession != "" && c.key == "") {
		return "", fmt.Errorf("attention pane changed or could not be verified")
	}
	req.pane = c.key
	return c.text, nil
}
