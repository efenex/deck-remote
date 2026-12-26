package main

// Fake agent-deck + tmux backend for the iOS playtest (docs/PLAYTEST.md). Untagged so that
// TestSweepExecCounts runs in the default `go test ./...`. TestPlaytestFakeDeck is not a unit
// test: it skips unless FAKEDECK_ADDR/FAKEDECK_DIR are set, and then serves until killed. Run
// it through playtest/run.mjs, which builds a real deck-remote binary and points its --bin /
// --tmux-bin at playtest/fake/{agent-deck,tmux}; those thin shims forward argv+stdin here.
// Panes come from askSim (askmenu_test.go), the same fake Claude TUI the Go tests answer
// against, so a phone tap travels the real server path (attention -> respond -> send-keys ->
// re-read pane) without any live session.
//
//	FAKEDECK_ADDR=127.0.0.1:PORT FAKEDECK_DIR=/tmp/x go test -run TestPlaytestFakeDeck -timeout 0 .
//
// Control API (used by the driver): GET /state, POST /reset, POST /approval?id=...

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

type ptSession struct {
	ID, Title, Kind string // Kind: single | multi | static | idle | approval
	sim             *askSim
	unreadable      bool
	static          string // static pane (unsupported format) until Escape
	escaped         bool
	transcript      string // path, multi only
	toolUseID       string
}

type ptDeck struct {
	mu       sync.Mutex
	dir      string
	sessions []*ptSession
	log      []map[string]any
}

func ptOpt(label, desc string) attentionOption {
	return attentionOption{Label: label, Description: desc}
}

func ptQuestions(n int, variant string) []askQuestion {
	qs := []askQuestion{
		{Header: "Colour", Question: "Which colour should the playtest banner use?", Options: []attentionOption{
			ptOpt("Blue (Recommended)", "Matches the current theme accent."),
			ptOpt("Green", "Reads as success; may clash with the working badge."),
			ptOpt("Orange", "High contrast on the dark background."),
		}},
		{Header: "Size", Question: "How large should it be?", Options: []attentionOption{
			ptOpt("Compact", "One line, no icon."),
			ptOpt("Roomy", "Two lines with an icon."),
		}},
	}
	if variant != "" { // distinct question text = distinct request id per session
		qs[0].Question = strings.Replace(qs[0].Question, "playtest banner", variant+" banner", 1)
	}
	return qs[:n]
}

func (d *ptDeck) writeTranscript(se *ptSession, qs []askQuestion) {
	proj := filepath.Join(d.dir, "claude", "projects", "-playtest-"+se.ID)
	must(os.MkdirAll(proj, 0o755))
	se.transcript = filepath.Join(proj, "cid-"+se.ID+".jsonl")
	se.toolUseID = "toolu_playtest_" + strings.ReplaceAll(se.ID, "-", "_")
	rec := map[string]any{"type": "assistant", "isSidechain": false, "timestamp": time.Now().UTC().Format(time.RFC3339Nano),
		"message": map[string]any{"role": "assistant", "content": []any{map[string]any{
			"type": "tool_use", "id": se.toolUseID, "name": "AskUserQuestion", "input": map[string]any{"questions": qs}}}}}
	b, _ := json.Marshal(rec)
	must(os.WriteFile(se.transcript, append(b, '\n'), 0o644))
}

func must(err error) {
	if err != nil {
		panic(err)
	}
}

func (d *ptDeck) reset() {
	d.sessions = nil
	d.log = nil
	add := func(id, title, kind string) *ptSession {
		se := &ptSession{ID: id, Title: title, Kind: kind}
		d.sessions = append(d.sessions, se)
		return se
	}
	for _, id := range []string{"pt-single", "pt-other", "pt-dismiss"} {
		se := add(id, map[string]string{"pt-single": "single question", "pt-other": "other answer", "pt-dismiss": "draft during menu"}[id], "single")
		sim := newAskSim(pendingAsk{ToolUseID: "pane-only", Questions: ptQuestions(1, strings.TrimPrefix(id, "pt-"))})
		sim.single = true // pane-only (no transcript): the path the 11-30 phone was stuck on
		se.sim = sim
	}
	for _, id := range []string{"pt-review", "pt-resumed"} {
		se := add(id, map[string]string{"pt-review": "two-question review", "pt-resumed": "resumed review"}[id], "multi")
		qs := ptQuestions(2, strings.TrimPrefix(id, "pt-"))
		d.writeTranscript(se, qs)
		ask, ok := pendingAskFromTranscript(se.transcript)
		if !ok {
			panic("synthetic transcript not parsed as a pending AskUserQuestion")
		}
		se.sim = newAskSim(ask)
		if id == "pt-resumed" { // answered in the terminal, parked on the review page
			se.sim.pressDigit(3).pressDigit(2)
		}
	}
	un := add("pt-unsupported", "unsupported menu", "static")
	b, err := os.ReadFile("testdata/claude/askq-tabbed-pane.txt") // tabbed page, no transcript = read-only
	must(err)
	un.static = string(b)
	dr := add("pt-draft", "long draft", "idle")
	proj := filepath.Join(d.dir, "claude", "projects", "-playtest-pt-draft")
	must(os.MkdirAll(proj, 0o755))
	dr.transcript = filepath.Join(proj, "cid-pt-draft.jsonl")
	rec, _ := json.Marshal(map[string]any{"type": "assistant", "isSidechain": false, "timestamp": time.Now().UTC().Format(time.RFC3339Nano),
		"message": map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "text", "text": "Ready for a long instruction."}}}})
	must(os.WriteFile(dr.transcript, append(rec, '\n'), 0o644))
}

func (d *ptDeck) pane(se *ptSession) string {
	idle := "⏺ Ready for the next instruction.\n\n────────────────────────────────────────\n❯ \n────────────────────────────────────────\n  ⏵⏵ auto mode on (shift+tab to cycle)\n"
	switch se.Kind {
	case "approval":
		return claudeDialog
	case "static":
		if se.escaped {
			return idle
		}
		return se.static
	case "single", "multi":
		se.sim.captures++
		if se.sim.gone() {
			return idle
		}
		return se.sim.render()
	}
	return idle
}

func (d *ptDeck) find(id string) *ptSession {
	for _, se := range d.sessions {
		if se.ID == id {
			return se
		}
	}
	return nil
}

// cli answers one fake agent-deck invocation: args after "-p <profile>".
func (d *ptDeck) cli(args []string, stdin string) (string, int) {
	if len(args) >= 2 && args[0] == "-p" {
		args = args[2:]
	}
	j := func(v any) string { b, _ := json.Marshal(v); return string(b) }
	switch {
	case len(args) >= 1 && args[0] == "list":
		var out []map[string]any
		for _, se := range d.sessions {
			m := map[string]any{"id": se.ID, "title": se.Title, "path": "/playtest/" + se.ID, "group": "playtest", "tool": "claude",
				"status": "waiting", "tmux_session": se.ID, "profile": "default", "model": "fake",
				"last_activity_at": time.Now().UTC().Format(time.RFC3339)}
			if se.transcript != "" {
				m["claude_session_id"] = "cid-" + se.ID
			}
			out = append(out, m)
		}
		return j(out), 0
	case len(args) >= 2 && args[0] == "profile" && args[1] == "list":
		return j(map[string]any{"profiles": []any{map[string]any{"name": "default", "is_default": true}}, "default_profile": "default"}), 0
	case len(args) >= 3 && args[0] == "session" && args[1] == "send-keys":
		se := d.find(args[2])
		if se == nil {
			return "no such session", 1
		}
		rest := args[3:]
		for i := 0; i < len(rest); i++ {
			switch rest[i] {
			case "--text":
				i++
				d.key(se, "text", rest[i])
			case "--enter":
				d.key(se, "enter", "")
			case "--named-key":
				i++
				d.key(se, "named", rest[i])
			}
		}
		return "", 0
	case len(args) >= 3 && args[0] == "session" && args[1] == "send":
		se := d.find(args[2])
		if se == nil {
			return j(map[string]any{"error": "no such session"}), 1
		}
		if se.Kind != "idle" && !(se.sim != nil && se.sim.gone()) && !se.escaped {
			d.log = append(d.log, map[string]any{"t": time.Now().UnixMilli(), "session": se.ID, "op": "send-refused", "text": stdin})
			return j(map[string]any{"delivery": "menu_open", "error": "a menu is open"}), 1
		}
		d.log = append(d.log, map[string]any{"t": time.Now().UnixMilli(), "session": se.ID, "op": "send", "text": stdin, "args": args[3:]})
		if se.transcript != "" { // the agent answers, so a follow-up can settle as replied
			now := time.Now().UTC().Format(time.RFC3339Nano)
			u, _ := json.Marshal(map[string]any{"type": "user", "timestamp": now, "message": map[string]any{"role": "user", "content": stdin}})
			a, _ := json.Marshal(map[string]any{"type": "assistant", "isSidechain": false, "timestamp": now,
				"message": map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "text", "text": "Playtest reply to: " + stdin}}}})
			if f, err := os.OpenFile(se.transcript, os.O_APPEND|os.O_WRONLY, 0o644); err == nil {
				f.Write(append(append(u, '\n'), append(a, '\n')...))
				f.Close()
			}
		}
		return j(map[string]any{"delivery": "delivered"}), 0
	case len(args) >= 3 && args[0] == "session" && args[1] == "output":
		return j(map[string]any{"output": ""}), 0
	}
	d.log = append(d.log, map[string]any{"t": time.Now().UnixMilli(), "op": "unhandled-cli", "args": args})
	return "fakedeck: unhandled " + strings.Join(args, " "), 1
}

func (d *ptDeck) key(se *ptSession, kind, v string) {
	d.log = append(d.log, map[string]any{"t": time.Now().UnixMilli(), "session": se.ID, "op": "key", "kind": kind, "value": v})
	switch se.Kind {
	case "approval":
		if kind == "text" && v == "1" {
			se.Kind = "idle"
		}
	case "static":
		if kind == "named" && v == "Escape" {
			se.escaped = true
		}
	case "single", "multi":
		if kind == "named" && v == "Escape" {
			se.sim.keys = append(se.sim.keys, "key:Escape")
			se.sim.focus = len(se.sim.ask.Questions) + 1
			return
		}
		switch kind {
		case "text":
			se.sim.sendText(v)
		case "enter":
			se.sim.sendEnter()
		case "named":
			se.sim.sendNamed(v)
		}
		if se.sim.gone() && se.transcript != "" {
			rec := map[string]any{"type": "user", "message": map[string]any{"role": "user", "content": []any{map[string]any{
				"type": "tool_result", "tool_use_id": se.toolUseID, "content": "answered: " + strings.Join(se.sim.answers, " | ")}}}}
			b, _ := json.Marshal(rec)
			f, err := os.OpenFile(se.transcript, os.O_APPEND|os.O_WRONLY, 0o644)
			if err == nil {
				f.Write(append(b, '\n'))
				f.Close()
			}
		}
	}
}

// tmux answers one fake tmux invocation.
func (d *ptDeck) tmux(args []string) (string, int) {
	if len(args) >= 2 && args[0] == "-L" {
		args = args[2:]
	}
	if len(args) == 0 {
		return "", 1
	}
	switch args[0] {
	case "list-panes", "list-sessions":
		var names []string
		for _, se := range d.sessions {
			names = append(names, se.ID)
		}
		return strings.Join(names, "\n") + "\n", 0
	case "capture-pane":
		for i := 0; i+1 < len(args); i++ {
			if args[i] == "-t" {
				name := strings.TrimSuffix(args[i+1], ":^")
				if se := d.find(name); se != nil {
					if se.unreadable {
						return "can't find session", 1
					}
					return d.pane(se), 0
				}
			}
		}
		return "can't find session", 1
	case "display-message":
		for i, arg := range args {
			if arg == "capture-pane" {
				pane, code := d.tmux(args[i:])
				if code == 0 {
					return "100 %1 1\n" + pane, 0
				}
				return pane, code
			}
		}
		return "claude\n", 0
	case "show-environment":
		return "", 1
	}
	return "", 1
}

func TestPlaytestFakeDeck(t *testing.T) {
	addr, dir := os.Getenv("FAKEDECK_ADDR"), os.Getenv("FAKEDECK_DIR")
	if addr == "" || dir == "" {
		t.Skip("FAKEDECK_ADDR / FAKEDECK_DIR not set (run through playtest/run.mjs)")
	}
	d := &ptDeck{dir: dir}
	d.reset()
	mux := http.NewServeMux()
	call := func(fn func(args []string, stdin string) (string, int)) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			var req struct {
				Args  []string `json:"args"`
				Stdin string   `json:"stdin"`
			}
			b, _ := io.ReadAll(r.Body)
			_ = json.Unmarshal(b, &req)
			d.mu.Lock()
			out, code := fn(req.Args, req.Stdin)
			d.mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			json.NewEncoder(w).Encode(map[string]any{"stdout": out, "code": code})
		}
	}
	mux.HandleFunc("POST /cli", call(d.cli))
	mux.HandleFunc("POST /approval", func(w http.ResponseWriter, r *http.Request) {
		d.mu.Lock()
		defer d.mu.Unlock()
		se := d.find(r.URL.Query().Get("id"))
		if se == nil {
			http.NotFound(w, r)
			return
		}
		se.Kind = "approval"
		se.unreadable = r.URL.Query().Get("unreadable") == "1"
	})
	mux.HandleFunc("POST /tmux", call(func(a []string, _ string) (string, int) { return d.tmux(a) }))
	mux.HandleFunc("GET /state", func(w http.ResponseWriter, r *http.Request) {
		d.mu.Lock()
		defer d.mu.Unlock()
		st := map[string]any{"log": d.log}
		ss := map[string]any{}
		for _, se := range d.sessions {
			m := map[string]any{"kind": se.Kind, "escaped": se.escaped}
			if se.sim != nil {
				m["gone"], m["answers"], m["keys"], m["focus"] = se.sim.gone(), se.sim.answers, se.sim.keys, se.sim.focus
			}
			ss[se.ID] = m
		}
		st["sessions"] = ss
		json.NewEncoder(w).Encode(st)
	})
	mux.HandleFunc("GET /pane", func(w http.ResponseWriter, r *http.Request) {
		d.mu.Lock()
		defer d.mu.Unlock()
		if se := d.find(r.URL.Query().Get("id")); se != nil {
			captures := 0
			if se.sim != nil {
				captures = se.sim.captures
			}
			io.WriteString(w, d.pane(se))
			if se.sim != nil {
				se.sim.captures = captures
			}
		}
	})
	mux.HandleFunc("POST /reset", func(w http.ResponseWriter, r *http.Request) {
		d.mu.Lock()
		d.reset()
		d.mu.Unlock()
		fmt.Fprintln(w, "ok")
	})
	t.Logf("fakedeck on %s", addr)
	if err := http.ListenAndServe(addr, mux); err != nil {
		t.Fatal(err)
	}
}

// Counts captured on 7ed8f4b with all seven playtest sessions. Part of the
// default go test ./...; alone: go test -race -run '^TestSweepExecCounts$' .
func TestSweepExecCounts(t *testing.T) {
	d := &ptDeck{dir: t.TempDir()}
	t.Setenv("HOME", d.dir)
	t.Setenv("CLAUDE_CONFIG_DIR", filepath.Join(d.dir, "claude"))
	d.reset()
	// Replay the fake's read responses through real execs without starting
	// the interactive playtest driver or depending on its HTTP round trips.
	t.Setenv("PT_DIR", d.dir)
	list, _ := d.cli([]string{"list"}, "")
	out, _ := d.cli([]string{"session", "output", "pt-single"}, "")
	names, _ := d.tmux([]string{"list-panes"})
	mustWrite(t, filepath.Join(d.dir, "list"), list)
	mustWrite(t, filepath.Join(d.dir, "out"), out)
	mustWrite(t, filepath.Join(d.dir, "names"), names)
	for _, se := range d.sessions {
		pane, _ := d.tmux([]string{"capture-pane", "-t", se.ID + ":^"})
		mustWrite(t, filepath.Join(d.dir, se.ID), pane)
	}
	cli, _ := fakeTmux(t, `case "$3" in
 list) cat "$PT_DIR/list";;
 session) cat "$PT_DIR/out";;
 *) exit 1;;
 esac`)
	tmux, _ := fakeTmux(t, `case "$1" in
 list-panes) cat "$PT_DIR/names";;
 capture-pane) cat "$PT_DIR/${3%:^}";;
 *) exit 1;;
 esac`)
	s := testServer(t, config{bin: cli, tmuxBin: tmux})
	seen := map[string]*sessWatch{}
	for i, want := range [][2]int64{{15, 7}, {8, 0}} {
		beforeT, beforeA := s.execTmux.Load(), s.execAdeck.Load()
		s.sweep(context.Background(), seen, true)
		got := [2]int64{s.execTmux.Load() - beforeT, s.execAdeck.Load() - beforeA}
		t.Logf("sweep %d: tmux, agent-deck = %v", i, got)
		if got != want || len(seen) != len(d.sessions) {
			t.Fatalf("want %v, saw %d sessions", want, len(seen))
		}
	}
}
