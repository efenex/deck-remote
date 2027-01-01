package main

import (
	"regexp"
	"strconv"
	"strings"
)

var (
	composerRule     = regexp.MustCompile(`^[─━]{6,}`)
	composerConflict = regexp.MustCompile(`(?i)^\s*(?:bash command|edit file|create file|write file)\s*$|^[\s│]*(?:[❯›>]\s*)?\d+[.)](?:\s|$)|←\s+[☐☒✔]|^[\s│]*[☐☒]|enter to select|esc to cancel|tab to amend|do you want|ready to submit|review your answers`)
	optionCursor     = regexp.MustCompile(`^([\s│]*)[❯›](\s*\d+[.)]\s+\S)`)
)

// A working composer is evidence too: an approval or menu replaces it.
// Look only at the last pair of rules. Never skip a newer incomplete layout
// in search of a composer somewhere in the 2000 lines of scrollback.
func claudeIdle(pane string) bool {
	lines := cleanPaneLines(pane)
	for bottom := len(lines) - 1; bottom >= max(1, len(lines)-12); bottom-- {
		if !composerRule.MatchString(lines[bottom]) {
			continue
		}
		for top := bottom - 1; top >= max(0, bottom-29); top-- {
			if !composerRule.MatchString(lines[top]) {
				continue
			}
			if top+1 == bottom || !strings.HasPrefix(lines[top+1], "❯") {
				return false
			}
			for i, line := range lines[top+1:] {
				line = strings.ReplaceAll(line, "\u00a0", " ")
				if composerConflict.MatchString(line) || i > 0 && strings.HasPrefix(strings.TrimSpace(line), "❯") {
					return false
				}
				low := strings.ToLower(line)
				for _, marker := range claudePermissionMarkers {
					if strings.Contains(low, marker) {
						return false
					}
				}
			}
			return true
		}
		return false
	}
	return false
}

// The frame is a display alias, not a verdict or a response guard. Replace
// the option selector with the space it occupies; retain indentation, tabs,
// wrapped rows, quoted rules, and even apparently insignificant command spaces.
func promptFrame(dialog string) string {
	lines := strings.Split(dialog, "\n")
	// Commands can themselves quote an option, including its cursor.
	// Only the final selected row belongs to the parsed menu.
	for i := len(lines) - 1; i >= 0; i-- {
		if optionCursor.MatchString(lines[i]) {
			lines[i] = optionCursor.ReplaceAllString(lines[i], "${1} ${2}")
			break
		}
	}
	out := lines[:0]
	for _, line := range lines {
		if line != "" && strings.Trim(line, "─━╌") == "" {
			continue
		}
		out = append(out, line)
	}
	return strconv.FormatUint(hashStr(strings.Join(out, "\n")), 16)
}

func questionFrame(pane string) string {
	lines := cleanPaneLines(pane)
	for i := len(lines) - 1; i >= max(0, len(lines)-claudeMenuMax); i-- {
		tabs, single, ok := parseAskHead(lines[i])
		if ok && !single {
			return promptFrame("questions " + tabNames(tabs)) // its pages and its review are one prompt
		}
		if ok || claudeMenuHeader.MatchString(lines[i]) || askTabRow.MatchString(lines[i]) {
			lines = lines[i:]
			break
		}
	}
	for i, l := range lines {
		if claudeMenuFooter.MatchString(l) || strings.TrimSpace(l) == "Ready to submit your answers?" {
			if claudeMenuFooter.MatchString(l) {
				lines = lines[:i+1]
			} else {
				lines = lines[:min(i+3, len(lines))]
			}
			break
		}
	}
	return promptFrame(strings.Join(lines, "\n"))
}
