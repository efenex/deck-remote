package main

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
)

// Captured tmux -e framing/SGR, with private text and geometry sanitized.
// The starter variant uses the installed client's stock placeholder literal.
func suggestionFixture(t *testing.T, name string) string {
	t.Helper()
	b, err := os.ReadFile("testdata/claude/suggestion-" + name + ".ansi")
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestClaudePromptSuggestion(t *testing.T) {
	shown := suggestionFixture(t, "shown")
	const text = "Review the changes"
	session := mapMenuSession(menuSessionWire{Tool: "claude", Command: "/usr/bin/claude --resume"}, "default")
	for _, tc := range []struct{ name, pane, want string }{
		{"shown", shown, text},
		{"typed", suggestionFixture(t, "typed"), ""},
		{"empty", suggestionFixture(t, "empty"), ""},
		{"fresh example", suggestionFixture(t, "starter"), ""},
		{"example after reply", strings.Replace(shown, text, `Try "fix typecheck errors"`, 1), ""},
		{"custom fresh placeholder", strings.Replace(suggestionFixture(t, "starter"), `Try "fix typecheck errors"`, "Ask anything", 1), ""},
		{"scrollback", shown + suggestionFixture(t, "empty"), ""},
		{"partially typed", strings.Replace(shown, "\x1b[2m"+text, "Rev\x1b[2miew the changes", 1), ""},
		{"accepted on desktop", strings.Replace(shown, "\x1b[2m"+text, text, 1), ""},
		{"busy", shown + "esc to interrupt\n", ""},
		{"wrapped", strings.Replace(shown, text, "Review the\n  changes", 1), ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := newActivityCache()
			c.update("s", session.parseActivity(shown)) // replace even a previously positive result
			got := c.update("s", session.parseActivity(tc.pane)).info()
			if got.PromptSuggestion != tc.want {
				t.Fatalf("got %q, want %q", got.PromptSuggestion, tc.want)
			}
			b, err := json.Marshal(got)
			if err != nil {
				t.Fatal(err)
			}
			if strings.Contains(string(b), `"promptSuggestion":`) != (tc.want != "") {
				t.Fatalf("unexpected wire reply: %s", b)
			}
		})
	}
}

func TestPromptSuggestionOnlyDirectClaude(t *testing.T) {
	for _, m := range []menuSessionWire{
		{Tool: "claude", Command: "clodex claude -- --model example"},
		{Tool: "claude", Command: "claude", Wrapper: "clodex"},
		{Tool: "claude"}, {Tool: "codex", Command: "codex"}, {Tool: "opencode", Command: "opencode"}, {Tool: "pi", Command: "pi"},
	} {
		if a := mapMenuSession(m, "default").parseActivity(suggestionFixture(t, "shown")); a.PromptSuggestion != "" {
			t.Errorf("%+v: got suggestion", m)
		}
	}
}
