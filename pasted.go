package main

import (
	"regexp"
	"strings"
	"unicode"
)

// Claude Code wraps text that was pasted into its prompt, by hand or by
// agent-deck, in a pair of tags. Each stands alone on its line, and both carry
// the same id:
//
//	<pasted_content id="0a1b">
//	the text
//	</pasted_content id="0a1b">
//
// They are for the model. The transcript keeps them; the phone shows the text.

var (
	pasteOpenRE = regexp.MustCompile(`^<pasted_content id="([0-9a-f]{4,64})">\r?$`)
	codeFenceRE = regexp.MustCompile("^ {0,3}(`{3,}|~{3,})(.*)$")
)

// stripPasted removes the tag lines of every such pair and nothing else. Tags in
// the middle of a line, in a fenced code block, without their partner, or inside
// another paste are somebody's text and stay.
func stripPasted(s string) string {
	if !strings.Contains(s, "<pasted_content id=") {
		return s
	}
	lines := strings.Split(s, "\n")
	out := make([]string, 0, len(lines))
	fence := ""
	for i := 0; i < len(lines); i++ {
		line := lines[i]
		if m := codeFenceRE.FindStringSubmatch(strings.TrimSuffix(line, "\r")); m != nil {
			switch {
			case fence == "":
				if m[1][0] != '`' || !strings.Contains(m[2], "`") { // else it is inline code
					fence = m[1]
				}
			case strings.HasPrefix(m[1], fence) && strings.TrimSpace(m[2]) == "":
				fence = ""
			}
		}
		if fence == "" {
			if m := pasteOpenRE.FindStringSubmatch(line); m != nil {
				if n := pasteEnd(lines[i+1:], m[1]); n >= 0 {
					out = append(out, lines[i+1:i+1+n]...) // as it was pasted
					i += n + 1
					continue
				}
			}
		}
		out = append(out, line)
	}
	return strings.Join(out, "\n")
}

// pastedText trims a message but keeps the indent of the first pasted line,
// which TrimSpace alone would eat.
func pastedText(s string) string {
	lines := strings.Split(stripPasted(strings.TrimSpace(s)), "\n")
	i := 0
	for i < len(lines) && strings.Trim(lines[i], " \t\r") == "" {
		i++
	}
	return strings.TrimRightFunc(strings.Join(lines[i:], "\n"), unicode.IsSpace)
}

// pasteEnd is the index of the closing tag line of paste id, -1 when there is none.
func pasteEnd(lines []string, id string) int {
	for i, l := range lines {
		if strings.TrimSuffix(l, "\r") == `</pasted_content id="`+id+`">` {
			return i
		}
	}
	return -1
}
