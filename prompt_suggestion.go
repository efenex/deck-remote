package main

import (
	"path/filepath"
	"regexp"
	"strings"
)

// A clodex-launched TUI also identifies itself as tool=claude. Use positive
// launcher evidence, not the title/model; an unknown launcher gets no chip.
func directClaude(tool, command, wrapper string) bool {
	argv := strings.Fields(command)
	return tool == "claude" && wrapper == "" && len(argv) > 0 && filepath.Base(argv[0]) == "claude"
}

// Observed in capture-pane -e: ❯ NBSP then SGR 2 around the *whole* prediction.
// A typed prefix with a dim completion, a tinted prompt glyph and unstyled
// input are not equivalent. Deliberately fail closed on unfamiliar styling.
var ghostRow = regexp.MustCompile(`^(?:\x1b\[[0-9;]*m)*❯[  ](?:\x1b\[(?:0;)?2m)([^\x00-\x1f\x7f]+)(?:\x1b\[(?:0|22)?m)* *$`)

func claudePromptSuggestion(pane string, cleanLines []string) string {
	// Use only the bottommost composer frame. Earlier ones are scrollback.
	// Do not return fragments from wrapped or elided inputs.
	for i, seen := len(cleanLines)-1, 0; i >= 2 && seen < liveTailLines; i-- {
		line := strings.TrimSpace(cleanLines[i])
		if line == "" {
			continue
		}
		seen++
		if strings.HasPrefix(line, "❯") {
			return ""
		}
		if !strings.HasPrefix(line, "───") || strings.Trim(line, "─") != "" {
			continue
		}
		upper := strings.TrimSpace(cleanLines[i-2]) // may include the session title
		if !strings.HasPrefix(upper, "───") || !strings.HasSuffix(upper, "─") || !strings.HasPrefix(cleanLines[i-1], "❯") {
			return ""
		}
		// Extract the corresponding raw row from the tail, without splitting
		// the entire 2000-line ANSI capture a second time.
		for j := len(cleanLines) - 1; j >= i; j-- {
			end := strings.LastIndexByte(pane, '\n')
			if end < 0 {
				return ""
			}
			pane = pane[:end]
		}
		row := pane[strings.LastIndexByte(pane, '\n')+1:]
		m := ghostRow.FindStringSubmatch(row)
		if m == nil {
			return ""
		}
		text := strings.TrimSpace(m[1])
		if text == "" || strings.HasPrefix(text, `Try "`) || strings.HasPrefix(text, "Try “") || strings.HasSuffix(text, "…") {
			return ""
		}
		// A starter placeholder can also be dim. Require a rendered assistant
		// turn above the frame, independently of the stock Try "…" exclusion.
		for j := i - 3; j >= 0; j-- {
			if strings.HasPrefix(cleanLines[j], "● ") || strings.HasPrefix(cleanLines[j], "⏺ ") {
				return text
			}
		}
		return ""
	}
	return ""
}
