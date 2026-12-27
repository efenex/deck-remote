package main

import (
	"context"
	"net/http"
	"regexp"
	"strings"
	"time"
)

// Live "what is the agent doing right now" parsed from the tmux pane. Best-effort
// and Claude-Code-UI-specific: when Claude is working it renders a spinner line
// like "✽ Channelling… (1m 12s · ↓ 2.1k tokens)" and in-progress tool calls like
// "⏺ Bash(…)" / "⏺ Task(…)" with "⎿ Running…". A Task(…) tool IS a subagent.

type activityInfo struct {
	Working          bool   `json:"working"`
	Activity         string `json:"activity,omitempty"`
	CurrentTool      string `json:"currentTool,omitempty"`
	PromptSuggestion string `json:"promptSuggestion,omitempty"`
	// Stalled is set by the watcher's stall detection (NOT by parseActivity): the
	// agent still reports working=true, but the spinner label has been frozen
	// across consecutive polls — a "frozen/stalled spinner", not live work.
	Stalled bool `json:"stalled,omitempty"`
	// Optional harness-specific progress identity used only by stepStall.
	stallKey    string
	stallKeySet bool
	// replayed marks an info built from the cache rather than a fresh pane or
	// transcript read; stepStall must not count it as a new observation.
	replayed bool
}

// activityWithAttention is the claude /api/rc/activity reply.
type activityWithAttention struct {
	activityInfo
	Subagents     *subagentSummary `json:"subagents,omitempty"`
	AttentionID   string           `json:"attentionId,omitempty"`
	AttentionKind string           `json:"attentionKind,omitempty"`
}

func codexPaneProgressKey(pane string) string {
	lines := strings.Split(stripANSI(pane), "\n")
	start := len(lines) - 14
	if start < 0 {
		start = 0
	}
	for i := len(lines) - 1; i >= start; i-- {
		line := strings.TrimSpace(lines[i])
		if strings.Contains(strings.ToLower(line), "esc to interrupt") {
			return line
		}
	}
	return ""
}

// spinnerLineRe matches Claude's live "thinking" status line by its PARENTHESIZED
// token counter, e.g. "Whisking… (5m 46s · ↓ 15.8k tokens · …)". Requiring the
// "↓ <count> tokens" to sit INSIDE parentheses is what separates the live spinner
// from other lines that also carry a "↓ N tokens" counter but freeze — and so
// would read as a stalled spinner. The false positives this rules out (seen in the
// wild): a completed subagent batch ("name  desc … 9/9 agents done · 13m 19s · ↓
// 397.4k tokens", counter NOT in parens) and wrapped fragments ("22.4k tokens)").
// The numeric count ([~\d]) is required so prose mentioning "↓ tokens" — including
// this parser's own docs — isn't matched either.
var spinnerLineRe = regexp.MustCompile(`\([^)]*↓\s*[~\d][^)]*token`)

// toolCallRe pulls "Bash(…)" / "Task(…)" / "Edit(…)" out of a "⏺ Tool(…)" line.
var toolCallRe = regexp.MustCompile(`([A-Z][A-Za-z]+\([^\n]*)`)

// leadingGlyphRe strips the spinner glyph + spaces at the start of a line.
var leadingGlyphRe = regexp.MustCompile(`^[^\p{L}\p{N}]+`)

// liveTailLines bounds how far up from the bottom of the pane we look for the
// live status line / in-progress tool. Claude renders these at the very bottom
// while working; identical markers higher up are scrollback (completed tool
// calls, message text, docs) and must NOT be read as live activity.
const liveTailLines = 12

func (se sessionInfo) parseActivity(pane string) activityInfo {
	clean := stripANSI(pane)
	lines := strings.Split(clean, "\n")

	// Live region: the last few non-empty lines, bottom-first.
	tail := make([]string, 0, liveTailLines)
	for i := len(lines) - 1; i >= 0 && len(tail) < liveTailLines; i-- {
		if t := strings.TrimSpace(lines[i]); t != "" {
			tail = append(tail, t)
		}
	}

	var a activityInfo
	// Primary signal: a real spinner line (with a token count) in the live region.
	for _, t := range tail {
		if spinnerLineRe.MatchString(t) {
			a.Working = true
			a.Activity = strings.TrimSpace(leadingGlyphRe.ReplaceAllString(t, ""))
			break
		}
	}
	// Fallback signal: "esc to interrupt" in the live region (not reliably present,
	// so secondary). Restricted to the tail so scrollback can't trip it.
	if !a.Working {
		for _, t := range tail {
			if strings.Contains(strings.ToLower(t), "esc to interrupt") {
				a.Working = true
				break
			}
		}
	}
	if !a.Working {
		if se.plainClaude {
			a.PromptSuggestion = claudePromptSuggestion(pane, lines)
		}
		return a // idle: no live activity, and a "current tool" would be meaningless
	}

	// Current tool: the closest-to-bottom "⏺ Tool(…)" in the live region.
	for _, t := range tail {
		idx := strings.Index(t, "⏺ ")
		if idx < 0 {
			continue
		}
		cand := strings.TrimSpace(t[idx+len("⏺ "):])
		if m := toolCallRe.FindString(cand); m != "" {
			// trim absurdly long arg dumps to a readable snippet
			if r := []rune(m); len(r) > 80 {
				m = string(r[:80]) + "…)"
			}
			a.CurrentTool = m
			break
		}
	}
	return a
}

// activityFreshFor bounds how long a cached activity entry is served before a
// read re-scrapes. The watcher refreshes every watchInterval (6s); past this
// window we assume it fell behind (a slow sweep, a session it skipped, a churned
// tmux id) and capture on demand, so a read never serves indefinitely-stale
// state — this is what surfaces the current activity when the PWA (re)opens.
const activityFreshFor = 10 * time.Second

// liveActivity returns the session's parsed live activity. It serves the watcher's
// activity cache (the single pane-reader) while fresh, and otherwise — a cold miss
// OR a stale entry — does an on-demand capture+parse so the value reflects reality
// at read time. The on-demand path reseeds the cache so stall detection keeps
// accumulating. A scrape failure falls back to the last cached value (stale beats
// empty) rather than blanking the session.
func (s *server) liveActivity(ctx context.Context, se sessionInfo) activityInfo {
	obs := s.observeActivity(ctx, se, "", false)
	snap, _ := s.applyLegacy(se, obs, legacyRead)
	return snap.Activity
}

// The session list takes the activity from memory. Captures are paced at two a second for the whole
// server (tmuxbudget.go), so a list that captured each of 75 live panes took 37 s and more, on an idle
// machine too, and took those slots from the watcher, which captures the same panes. What the watcher
// has not seen yet is left out, as for a capture that the budget refuses.
type paneMemoryKey struct{}

func withPaneMemory(ctx context.Context) context.Context {
	return context.WithValue(ctx, paneMemoryKey{}, true)
}

func paneMemory(ctx context.Context) bool { return ctx.Value(paneMemoryKey{}) != nil }

func (s *server) observeActivity(ctx context.Context, se sessionInfo, pane string, paneOK bool) observation {
	obs := observation{sampledAt: time.Now()}
	if !paneOK {
		if st, ok := s.acts.get(se.ID); ok && time.Since(st.updatedAt) < activityFreshFor {
			obs.Activity, obs.cachedStall = st.info(), st.Stalled
			obs.Activity.Stalled = false
			return obs
		}
		if paneMemory(ctx) {
			obs.paneErr = errTmuxThrottled
		} else {
			pane, obs.paneErr = s.paneFor(ctx, se)
		}
		if obs.paneErr != nil {
			if st, ok := s.acts.get(se.ID); ok {
				obs.Activity, obs.cachedStall = st.info(), st.Stalled
				obs.Activity.Stalled = false
				obs.Activity.PromptSuggestion = "" // no fresh pane: do not offer a stale draft
			}
			return obs
		}
	}
	obs.captured = true
	obs.Activity = se.parseActivity(pane)
	return obs
}

// GET /api/rc/activity?id=<id> — live activity for one session (the detail view
// polls this). Best-effort: empty/working=false if the pane can't be read.
func (s *server) handleActivity(w http.ResponseWriter, r *http.Request) {
	id := r.URL.Query().Get("id")
	if id == "" {
		httpError(w, http.StatusBadRequest, "missing id")
		return
	}
	ctx, cancel := cliCtx(withProfile(r.Context(), reqProfile(r)), 10*time.Second)
	defer cancel()
	se, err := s.findSession(ctx, id)
	if err != nil {
		httpError(w, http.StatusNotFound, err.Error())
		return
	}
	if !structuredHarness(se.Tool) {
		writeJSON(w, http.StatusOK, activityInfo{})
		return
	}
	if se.Tool == "claude" {
		// The sheet polls this every 3 s: it also carries the pending request's id (from the
		// sweep's cache, no exec), so a card that appears while the sheet is open is fetched.
		a := activityWithAttention{activityInfo: s.liveActivity(ctx, se)}
		// A cached capture may predate a launcher switch.
		if !se.plainClaude {
			a.PromptSuggestion = ""
		}
		a.Subagents = s.childSummary(ctx, se)
		if attn, ok := s.attn.get(se.ID); ok && attn.Pending {
			a.AttentionID, a.AttentionKind = attn.ID, attn.Kind
			a.PromptSuggestion = ""
		}
		writeJSON(w, http.StatusOK, a)
		return
	}
	snap, snapErr := s.snapshot(ctx, se, "", false)
	if snapErr != nil || snap.DegradedReason != "" {
		writeJSON(w, http.StatusOK, activityInfo{})
		return
	}
	writeJSON(w, http.StatusOK, snap.Activity)
}
