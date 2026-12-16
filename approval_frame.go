package main

import (
	"regexp"
	"strings"
)

var approvalQuestion = regexp.MustCompile("^ ?Do you want to ")

// Everything above the live question, byte for byte. The option rows below it
// hold the operator's half-typed amendment, not the request.
func approvalFrame(text string) string {
	lines := strings.Split(text, "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		if approvalQuestion.MatchString(lines[i]) {
			return promptFrame(strings.Join(lines[:i+1], "\n"))
		}
	}
	return promptFrame(text)
}
