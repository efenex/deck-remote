package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// pageStep answers the page on the screen as the phone does: card, answer, keys.
func pageStep(t *testing.T, s *askSim, a attentionAnswer, hook func(io *askIO)) (attentionInfo, bool, error) {
	t.Helper()
	pane := s.render()
	info, err := claudeAdapter{}.Attention(context.Background(), sessionInfo{}, pane, true)
	if err != nil || !info.page || info.ReadOnly {
		t.Fatalf("no page to answer: %+v %v\n%s", info, err, pane)
	}
	io := s.io()
	ask := io.pageWalk(info.Questions[0], pane)
	a.ID = "q0"
	picks, err := askPicks(ask, []attentionAnswer{a})
	if err != nil {
		t.Fatal(err)
	}
	if hook != nil {
		hook(&io)
	}
	_, cleared, err := answerAsk(context.Background(), io, ask, picks)
	return info, cleared, err
}

func TestPagesAnswerOneByOne(t *testing.T) {
	askSimV2 = true
	defer func() { askSimV2 = false }()
	ask := extras(2)
	ask.Questions = append(ask.Questions, colourSize(1).Questions...)
	s := newAskSim(ask)
	var ids []string
	for _, step := range []struct {
		a    attentionAnswer
		keys string
	}{
		{attentionAnswer{Options: []int{1, 3}, Answer: "extra"}, "text:1|text:3|key:Down|key:Down|key:Down|text:extra|key:Up|key:Right"},
		{attentionAnswer{Answer: "Large"}, "text:2"},
		{attentionAnswer{Answer: "bright green"}, "text:3|text:bright green|enter"},
	} {
		s.keys = nil
		info, cleared, err := pageStep(t, s, step.a, nil)
		if err != nil || cleared || strings.Join(s.keys, "|") != step.keys {
			t.Fatalf("cleared=%v err=%v keys=%v", cleared, err, s.keys)
		}
		ids = append(ids, info.ID)
	}
	if ap, _ := parseAskPane(s.render()); !ap.Review || strings.Join(ap.Answers, "|") != "One, Three, extra|Large|bright green" {
		t.Errorf("review %+v", ap)
	}
	if len(slices.Compact(ids)) != 1 {
		t.Errorf("one menu, more prompts: %v", ids)
	}
}

func TestLonePageCloses(t *testing.T) {
	askSimV2 = true
	defer func() { askSimV2 = false }()
	for _, c := range []struct {
		ask  pendingAsk
		a    attentionAnswer
		keys string
	}{{extras(1), attentionAnswer{Options: []int{2}}, "text:2|key:Right|enter"}} {
		s := newAskSim(c.ask)
		if _, cleared, err := pageStep(t, s, c.a, nil); err != nil || !cleared || !s.gone() || strings.Join(s.keys, "|") != c.keys {
			t.Errorf("cleared=%v err=%v keys=%v", cleared, err, s.keys)
		}
	}
}

// Whatever changes on the screen between the card and the key, no further key goes out.
func TestPageChangedUnderTheThumb(t *testing.T) {
	askSimV2 = true
	defer func() { askSimV2 = false }()
	other := extras(2)
	other.Questions[0].Header = "Others"
	for name, c := range map[string]struct {
		change func(s *askSim)
		keys   int
	}{
		"another page":         {func(s *askSim) { s.focus = 1 }, 0},
		"a check mark":         {func(s *askSim) { s.toggleMulti(2) }, 0},
		"the cursor":           {func(s *askSim) { s.cursor = 1 }, 0},
		"typing at the laptop": {func(s *askSim) { s.editing, s.cursor = true, 3 }, 0},
		"another menu":         {func(s *askSim) { s.ask = other }, 0},
		"closed":               {func(s *askSim) { s.focus = 3 }, 0},
	} {
		t.Run(name, func(t *testing.T) {
			s := newAskSim(extras(2))
			_, cleared, err := pageStep(t, s, attentionAnswer{Options: []int{1}}, func(*askIO) { c.change(s) })
			if !errors.Is(err, errAskChanged) || cleared || len(s.keys) != c.keys {
				t.Errorf("err=%v cleared=%v keys=%v", err, cleared, s.keys)
			}
		})
	}
	// The key did not land: that is said, and it is not pressed again.
	s := newAskSim(colourSize(2))
	_, _, err := pageStep(t, s, attentionAnswer{Answer: "Red"}, func(io *askIO) {
		io.text = func(context.Context, string) error { s.keys = append(s.keys, "lost"); return nil }
	})
	if err == nil || len(s.keys) != 1 {
		t.Errorf("err=%v keys=%v", err, s.keys)
	}
}

// stepDeck is an agent-deck that shows one screen after the other: each send brings the next one.
func stepDeck(t *testing.T, screens ...string) (s *server, se sessionInfo, keys func() string) {
	t.Helper()
	dir := t.TempDir()
	for i, screen := range screens {
		mustWrite(t, filepath.Join(dir, fmt.Sprint("screen", i)), screen)
	}
	mustWrite(t, filepath.Join(dir, "n"), "0")
	mustWrite(t, filepath.Join(dir, "keys"), "")
	bin := filepath.Join(dir, "agent-deck")
	script := "#!/bin/sh\nd='" + dir + "'; n=$(cat $d/n)\ncase \" $* \" in\n" +
		"*' send-keys '*) echo \"$*\" >> $d/keys; echo $((n+1)) > $d/n;;\n*' output '*) cat $d/screen$n;;\nesac\n"
	if err := os.WriteFile(bin, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CLAUDE_CONFIG_DIR", t.TempDir())
	s = testServer(t, config{bin: bin, tmuxBin: "/nonexistent", homeDir: t.TempDir()})
	se = sessionInfo{ID: "m1", Title: "menu", Tool: "claude"}
	s.lists.m["default"] = listCacheEntry{sessions: []sessionInfo{se}, at: time.Now().Add(time.Hour)}
	return s, se, func() string {
		var out []string
		for l := range strings.SplitSeq(strings.TrimSpace(mustRead(t, filepath.Join(dir, "keys"))), "\n") {
			l = strings.TrimSuffix(l, " --primary")
			if i := strings.Index(l, "--text "); i >= 0 {
				out = append(out, l[i+7:])
			} else if i := strings.Index(l, "--named-key "); i >= 0 {
				out = append(out, l[i+12:])
			} else if l != "" {
				out = append(out, l)
			}
		}
		return strings.Join(out, "|")
	}
}

// The way of a tap through the server: card, page answer, next card, review, sent.
func TestPagesThroughTheServer(t *testing.T) {
	fix := func(name string) string { return claudeFixture(t, "askm-"+name+".txt") }
	ctx := context.Background()
	s, se, keys := stepDeck(t, fix("tabs"), fix("tabs-digit"), fix("tabs-editing-empty"), fix("tabs-editing"), fix("tabs-review"), fix("submitted"))
	a := claudeAdapter{s}
	card := func(want string) attentionInfo {
		t.Helper()
		pane, err := s.guardedPane(ctx, se, &attentionResponseRequest{})
		if err != nil {
			t.Fatal(err)
		}
		info, _ := a.Attention(ctx, se, pane, true)
		if strings.Join(info.Actions, ",") != want {
			t.Fatalf("card %+v, want %s", info, want)
		}
		return info
	}
	respond := func(info attentionInfo, action, answer string) (attentionResponseResult, error) {
		req := attentionResponseRequest{AttentionID: info.ID, Action: action, MenuState: info.MenuState}
		if action == "answer" {
			req.Answers = []attentionAnswer{{ID: "q0", Answer: answer}}
		}
		return a.RespondAttention(ctx, se, req)
	}
	first := card("answer,dismiss")
	stale := first
	stale.MenuState = "stale"
	for _, try := range []func() (attentionResponseResult, error){
		func() (attentionResponseResult, error) { return respond(stale, "answer", "Blue") },
		func() (attentionResponseResult, error) { return respond(first, "submit", "") },
		func() (attentionResponseResult, error) { return respond(first, "approve-once", "") },
	} {
		if res, err := try(); err == nil || keys() != "" {
			t.Fatalf("accepted: %+v, keys %q", res, keys())
		}
	}
	res, err := respond(first, "answer", "Blue")
	if err != nil || !res.Responded || res.Cleared || res.Reason == "" || keys() != "2" {
		t.Fatalf("first page: %+v %v keys %q", res, err, keys())
	}
	if _, err := respond(first, "answer", "Blue"); err == nil || keys() != "2" {
		t.Fatalf("the same tap again reached the next page: keys %q", keys())
	}
	if res, err = respond(card("answer,dismiss"), "answer", "my own size"); err != nil || res.Cleared || !strings.HasPrefix(keys(), "2|3|my own size|") {
		t.Fatalf("second page: %+v %v keys %q", res, err, keys())
	}
	before := keys()
	review := card("submit,dismiss")
	if review.ID != first.ID || !strings.Contains(review.Text, "my own size") {
		t.Errorf("review %+v", review)
	}
	if res, err = respond(review, "submit", ""); err != nil || !res.Cleared || keys() != before+"|1" {
		t.Fatalf("submit: %+v %v keys %q", res, err, keys())
	}
	if _, err := respond(review, "submit", ""); err == nil || keys() != before+"|1" {
		t.Errorf("sent twice: %q", keys())
	}

	// A lone question with several choices: the last key is Enter, and only on the right screen.
	s, se, keys = stepDeck(t, fix("lone"), fix("lone-digit"), fix("lone-submit"), fix("submitted"))
	a = claudeAdapter{s}
	lone := card("answer,dismiss")
	req := attentionResponseRequest{AttentionID: lone.ID, Action: "answer", MenuState: lone.MenuState, Answers: []attentionAnswer{{ID: "q0", Options: []int{2}}}}
	if res, err := a.RespondAttention(ctx, se, req); err != nil || !res.Cleared || !strings.HasPrefix(keys(), "2|Right|") || strings.Count(keys(), "|") != 2 {
		t.Errorf("lone: %+v %v keys %q", res, err, keys())
	}
}
