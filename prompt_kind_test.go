package main

import (
	"encoding/json"
	"strings"
	"testing"
)

const rule = "╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌"

// The layout of Claude Code 2.1.357, with made-up paths.
func claudeBox(heading, about, request, reason, question string) string {
	s := strings.Repeat("─", 60) + "\n " + heading + "\n │ " + about + "\n" + rule + "\n │ " + strings.ReplaceAll(request, "\n", "\n │ ") + "\n" + rule + "\n"
	if reason != "" {
		s += " │ " + strings.ReplaceAll(reason, "\n", "\n │  ") + "\n"
	}
	return s + "\n " + question + "\n ❯ 1. Yes\n   2. No\n\n tab to amend · ctrl+x r to report unwanted prompt · esc to cancel\n"
}

const proceed = "Do you want to proceed?"

func TestClaudePromptKind(t *testing.T) {
	const rm, move = `Dangerous rm operation on critical path: /srv/demo`, `permission-root relocation to "/srv/demo/wt" — a model-supplied worktree outside .claude/worktrees/`
	const key = `/srv/demo/.env.service resolves through a symlink to /srv/shared/.env.service, which is outside the allowed directories`
	for name, c := range map[string]struct{ pane, want string }{
		"rm":            {claudeBox("Bash command", "Clean up", "rm -r /srv/demo", rm, proceed), kindDelete},
		"rm wrapped":    {claudeBox("Bash command", "Clean up", "rm -r /srv/demo", "Dangerous rm\noperation on critical path: /srv/demo", proceed), kindDelete},
		"worktree":      {claudeBox("Tool use", "Creates an isolated worktree", "Entering worktree(/srv/demo/wt)", move, proceed), kindFolder},
		"key file":      {claudeBox("Bash command", "Look", "cat .env.service", key, proceed), kindKeyFile},
		"other symlink": {claudeBox("Bash command", "Look", "cat notes", strings.ReplaceAll(key, ".env.service", "notes.md"), proceed), kindCommand},
		"env template":  {claudeBox("Bash command", "Look", "cat x", strings.ReplaceAll(key, ".env.service", ".env.example"), proceed), kindCommand},
		"plain bash":    {claudeDialog, kindCommand},
		"edit":          {claudeBox("Edit file", "x.go", "- a\n+ b", "", "Do you want to make this edit to x.go?"), kindEdit},
		"edit key":      {claudeBox("Edit file", ".env", "- a\n+ b", "", "Do you want to make this edit to .env?"), kindKeyFile},
		"fetch":         {claudeBox("Fetch", "site", "https://example.test/", "", "Do you want to allow Claude to fetch this content?"), kindNetwork},
		"other tool":    {claudeBox("Tool use", "Some server", "thing(1)", "", proceed), ""},
		"other reason":  {claudeBox("Tool use", "Some server", "thing(1)", "Something new", proceed), ""},
		// The model's own words never decide.
		"quoted in request": {claudeBox("Tool use", rm, rm+"\n"+move+"\n"+rule+"\n"+rm, "", proceed), ""},
		"quoted, one rule":  {strings.Repeat("─", 60) + "\n Tool use\n" + rule + "\n " + rm + "\n " + proceed + "\n ❯ 1. Yes\n", ""},
		"quoted by bash":    {claudeBox("Bash command", move, `echo "`+rm+`"`, "", proceed), kindCommand},
	} {
		t.Run(name, func(t *testing.T) {
			if got := claudePromptKind(dialogExcerpt(c.pane)); got != c.want {
				t.Fatalf("kind %q, want %q", got, c.want)
			}
		})
	}
	if got := claudePromptKind(dialogExcerpt(mustRead(t, "testdata/claude/permission-with-subagents.txt"))); got != kindDelete {
		t.Fatalf("real capture: %q", got)
	}
	if got := claudePromptKind(dialogExcerpt(mustRead(t, "testdata/claude/permission-with-background-task.txt"))); got != kindCommand {
		t.Fatalf("real capture: %q", got)
	}
}

// Without both edges of the dialog the rows above it can be anything.
func TestPromptKindNeedsWholeDialog(t *testing.T) {
	pane := claudeBox("Bash command", "Clean up", "rm -r /srv/demo", "Dangerous rm operation on critical path: /srv/demo", proceed)
	pane = pane[:strings.Index(pane, " tab to amend")]
	info, err := claudeAdapter{testServer(t, config{})}.Attention(t.Context(), sessionInfo{ID: "s", Tool: "claude"}, pane, true)
	if err != nil || !info.Pending || !info.unanchored || info.what != "" {
		t.Fatalf("kind %q unanchored %v pending %v %v", info.what, info.unanchored, info.Pending, err)
	}
}

func TestOtherPromptKinds(t *testing.T) {
	for dialog, want := range map[string]string{
		"Would you like to run the following command?\n$ x":    kindCommand,
		"Command needs your approval.\n$ deploy":               kindCommand,
		`Do you want to approve network access to "x.test"?`:   kindNetwork,
		"$ echo Do you want to approve network access to x":    "",
		"Do you want to approve this app tool call?\n1. Allow": "",
	} {
		if got := codexPromptKind(dialog); got != want {
			t.Errorf("codex %q: %q, want %q", dialog, got, want)
		}
	}
	for want, p := range map[string]ocPermission{
		kindCommand: {Action: "shell", Resources: []string{"rm -rf x"}},
		kindEdit:    {Action: "edit", Resources: []string{"a.go"}},
		kindKeyFile: {Action: "read", Resources: []string{"/srv/id_ed25519"}},
		kindNetwork: {Action: "webfetch", Resources: []string{"https://example.test"}},
		"":          {Action: "something-new"},
	} {
		if got := opencodePromptKind(p); got != want {
			t.Errorf("opencode %+v: %q, want %q", p, got, want)
		}
	}
}

// What leaves for the push service: the session and a fixed kind, nothing from the prompt.
func TestWireTextHoldsNoPromptText(t *testing.T) {
	r := newPromptRig(t, "claude")
	r.sweep()
	secret := "hunter2-/srv/private/.env"
	r.show(claudeBox("Bash command", "About "+secret, "rm -r "+secret, "Dangerous rm operation on critical path: "+secret, proceed))
	r.s.recordAttention(sessionInfo{ID: "q", Title: "asker"}, attentionInfo{Pending: true, Kind: "question", ID: "q1", PromptID: "q1",
		Questions: []attentionQuestion{{Question: "Delete " + secret + "?"}}})
	ns := r.s.push.listNotifs(5, "")
	if len(ns) != 2 {
		t.Fatalf("cards %+v", ns)
	}
	if !strings.Contains(ns[0].Body, secret) {
		t.Fatal("the Inbox lost the question itself")
	}
	for i, want := range []string{questionWireBody, "Permission prompt: delete files — tap to review"} {
		var got pushPayload
		wire := cardPayload(ns[i]).wireBody()
		if err := json.Unmarshal(wire, &got); err != nil || got.Body != want || got.Title != ns[i].Title || got.ID != ns[i].ID {
			t.Errorf("wire %s", wire)
		}
		if strings.Contains(string(wire), "hunter2") || strings.Contains(string(wire), "private") {
			t.Errorf("prompt text on the wire: %s", wire)
		}
	}
}
