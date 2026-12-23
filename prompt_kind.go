package main

import (
	"regexp"
	"strings"
)

// What a permission prompt is about, for the notification text. The text goes
// through a push service, so it is only ever one of these fixed strings: never a
// word lifted from the prompt. "" means not recognised ("Permission prompt").
const (
	kindDelete  = "delete files"
	kindFolder  = "enter a folder"
	kindKeyFile = "key file"
	kindNetwork = "network"
	kindCommand = "run a command"
	kindEdit    = "change a file"
)

const (
	promptBodyTail   = " — tap to review"
	questionWireBody = "Question waiting — tap to answer"
)

func promptBody(kind string) string {
	if kind == "" {
		return "Permission prompt" + promptBodyTail
	}
	return "Permission prompt: " + kind + promptBodyTail
}

var (
	firstOptionRow  = regexp.MustCompile(`^[\s│]*(?:❯\s*)?1[.)]\s`)
	reasonDelete    = regexp.MustCompile(`^Dangerous\s+rm(?:dir)?\s+operation\b`)
	reasonFolder    = regexp.MustCompile(`^permission-root\s+relocation\s+to\s`)
	reasonSymlink   = regexp.MustCompile(`^(\S+)\s+resolves\s+through\s+a\s+symlink\s+to\s+(\S+)`)
	questionNetwork = regexp.MustCompile(`^Do you want to allow (?:Claude to fetch this content|this connection)\?`)
	questionFile    = regexp.MustCompile(`^Do you want to (?:make this edit to|create|overwrite) (.+)\?$`)
	keyFilePath     = regexp.MustCompile(`(?i)(?:^|/)(?:\.env(?:\.[\w-]+)*|id_(?:rsa|ed25519|ecdsa|dsa)|\.netrc|\.pgpass|credentials(?:\.json)?|[^/]+\.(?:pem|key|p12|pfx|kdbx))$|/\.(?:ssh|gnupg|aws)/`)
	envTemplate     = regexp.MustCompile(`(?i)\.(?:example|sample|template|dist)$`)
)

func isKeyFile(path string) bool {
	path = strings.Trim(path, "\"'`,;:()")
	return keyFilePath.MatchString(path) && !envTemplate.MatchString(path)
}

// claudePromptKind reads only the rows Claude Code writes itself: the heading,
// the question, and the reason between the box around the request and the
// question. The request in that box and its description are the model's words and
// can quote any of these phrases, so they never decide the kind.
func claudePromptKind(dialog string) string {
	var lines []string
	for _, l := range strings.Split(dialog, "\n") {
		lines = append(lines, strings.TrimRight(l, " "))
	}
	option := -1
	for i := len(lines) - 1; i >= 0 && option < 0; i-- {
		if firstOptionRow.MatchString(lines[i]) {
			option = i
		}
	}
	question, asked := -1, ""
	for i := option - 1; i >= 0 && question < 0; i-- {
		if t := dialogRow(lines[i]); strings.HasPrefix(t, "Do you want to ") {
			question, asked = i, t
		}
	}
	if question < 0 {
		return ""
	}
	heading := ""
	for _, l := range lines[:question] {
		if t := dialogRow(l); t != "" && strings.Trim(t, "─╭╮╌") == "" {
			continue
		} else if t != "" {
			heading = t
			break
		}
	}
	// One rule opens the request, one closes it. With fewer there is no telling
	// where the model's text ends.
	var rules []int
	for i, l := range lines[:question] {
		if l != "" && strings.Trim(l, "╌") == "" {
			rules = append(rules, i)
		}
	}
	if len(rules) >= 2 {
		var rows []string
		for _, l := range lines[rules[len(rules)-1]+1 : question] {
			if t := dialogRow(l); t != "" {
				rows = append(rows, t)
			}
		}
		reason := strings.Join(rows, "\n")
		switch {
		case reasonDelete.MatchString(reason):
			return kindDelete
		case reasonFolder.MatchString(reason):
			return kindFolder
		}
		if m := reasonSymlink.FindStringSubmatch(reason); m != nil && (isKeyFile(m[1]) || isKeyFile(m[2])) {
			return kindKeyFile
		}
	}
	if questionNetwork.MatchString(asked) {
		return kindNetwork
	}
	switch heading {
	case "Edit file", "Create file", "Write file":
		if m := questionFile.FindStringSubmatch(asked); m != nil && isKeyFile(m[1]) {
			return kindKeyFile
		}
		return kindEdit
	case "Bash command":
		return kindCommand
	}
	return ""
}

func dialogRow(line string) string { return strings.Trim(line, " \t│") }

// codexPromptKind: the excerpt starts at Codex's own question.
func codexPromptKind(dialog string) string {
	first, _, _ := strings.Cut(dialog, "\n")
	low := strings.ToLower(strings.TrimSpace(first))
	switch {
	case strings.HasPrefix(low, "do you want to approve network access to "):
		return kindNetwork
	case strings.HasPrefix(low, "would you like to run the following command"),
		strings.HasPrefix(low, "command needs your approval"):
		return kindCommand
	}
	return ""
}

func opencodePromptKind(p ocPermission) string {
	switch p.Action {
	case "read", "edit", "write":
		for _, r := range p.Resources {
			if isKeyFile(r) {
				return kindKeyFile
			}
		}
		if p.Action != "read" {
			return kindEdit
		}
	case "external_directory":
		return kindFolder
	case "webfetch", "websearch":
		return kindNetwork
	case "shell", "bash":
		return kindCommand
	}
	return ""
}
