package main

import (
	"context"
	"errors"
	"time"
)

// sessionCapabilities lets clients hide controls that cannot be made safe for
// the active harness. Structured=false means the terminal remains the only
// trustworthy surface.
type sessionCapabilities struct {
	Subagents     subagentCapabilities `json:"subagents"`
	Structured    bool                 `json:"structured"`
	History       bool                 `json:"history"`
	Replies       bool                 `json:"replies"`
	Activity      bool                 `json:"activity"`
	Ask           bool                 `json:"ask"`
	Images        bool                 `json:"images"`
	Slash         bool                 `json:"slash"`
	Queue         bool                 `json:"queue"`
	Steer         bool                 `json:"steer"`
	Interrupt     bool                 `json:"interrupt"`
	Attention     bool                 `json:"attention"`
	Approvals     bool                 `json:"approvals"`
	Questions     bool                 `json:"questions"`
	SlashCommands []slashCapability    `json:"slashCommands,omitempty"`
}

type slashCapability struct {
	Command     string `json:"command"`
	Description string `json:"description"`
}

var claudeSlashCapabilities = []slashCapability{
	{Command: "/compact", Description: "condense the conversation"},
	{Command: "/context", Description: "show context usage"},
	{Command: "/clear", Description: "clear the conversation"},
	{Command: "/diff", Description: "show working-tree diff"},
}

var codexSlashCapabilities = []slashCapability{
	{Command: "/compact", Description: "condense the conversation"},
	{Command: "/status", Description: "show session configuration"},
	{Command: "/diff", Description: "show working-tree diff"},
	{Command: "/review", Description: "review current changes"},
	{Command: "/permissions", Description: "change approval mode"},
	{Command: "/model", Description: "change the active model"},
	{Command: "/new", Description: "start a new task"},
}

type harnessSnapshot struct {
	Messages       []histMsg
	LastReply      string
	LastActivity   int64
	Activity       activityInfo
	State          string
	Attention      attentionInfo
	Sequence       int64
	DegradedReason string
	// HistoryTruncated: only the tail of a very large transcript was read. The
	// snapshot is still usable (activity, ask); older messages are missing.
	HistoryTruncated bool
}

type deliveryResult struct {
	State string
}

var errTerminalOnly = errors.New("structured controls unavailable; use the terminal")

// harnessAdapter is the narrow harness-specific boundary. Endpoint and watcher
// code consume snapshots/capabilities instead of knowing transcript formats or
// keystroke semantics.
type harnessAdapter interface {
	Capabilities(context.Context, sessionInfo) sessionCapabilities
	observe(context.Context, sessionInfo, string, bool) (observation, error)
	History(context.Context, sessionInfo) ([]histMsg, error)
	Attention(context.Context, sessionInfo, string, bool) (attentionInfo, error)
	Deliver(context.Context, sessionInfo, string, string, string, bool) (deliveryResult, error)
	Interrupt(context.Context, sessionInfo, string, bool) (bool, error)
	RespondAttention(context.Context, sessionInfo, attentionResponseRequest) (attentionResponseResult, error)
}

type genericAdapter struct{ s *server }

func (a genericAdapter) Capabilities(context.Context, sessionInfo) sessionCapabilities {
	return sessionCapabilities{}
}
func (a genericAdapter) observe(context.Context, sessionInfo, string, bool) (observation, error) {
	return observation{sampledAt: time.Now(), harnessSnapshot: harnessSnapshot{State: "idle", DegradedReason: "unsupported harness"}}, nil
}
func (a genericAdapter) History(context.Context, sessionInfo) ([]histMsg, error) { return nil, nil }
func (a genericAdapter) Attention(context.Context, sessionInfo, string, bool) (attentionInfo, error) {
	return attentionInfo{Unavailable: true}, nil // nothing was read, so nothing is ruled out
}
func (a genericAdapter) Deliver(context.Context, sessionInfo, string, string, string, bool) (deliveryResult, error) {
	return deliveryResult{}, errTerminalOnly
}
func (a genericAdapter) Interrupt(context.Context, sessionInfo, string, bool) (bool, error) {
	return false, errTerminalOnly
}
func (a genericAdapter) RespondAttention(context.Context, sessionInfo, attentionResponseRequest) (attentionResponseResult, error) {
	return attentionResponseResult{}, errTerminalOnly
}

// snapshotHarness reports whether a tool is driven through the adapter's
// snapshot/Deliver path (transcript-backed replies, request correlation)
// rather than the Claude-only agent-deck turn runner.
func snapshotHarness(tool string) bool {
	switch tool {
	case "codex", "pi", "omp", "opencode":
		return true
	}
	return false
}

// structuredHarness reports whether a tool has a structured adapter at all.
func structuredHarness(tool string) bool {
	return tool == "claude" || snapshotHarness(tool)
}

func (s *server) adapterFor(se sessionInfo) harnessAdapter {
	switch se.Tool {
	case "claude":
		return claudeAdapter{s: s}
	case "codex":
		return codexAdapter{s: s}
	case "pi":
		return piAdapter{s: s, root: ".pi"}
	case "omp":
		return piAdapter{s: s, root: ".omp"}
	case "opencode":
		return opencodeAdapter{s: s}
	default:
		return genericAdapter{s: s}
	}
}
