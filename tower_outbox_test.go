package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

// deckFake is an agent-deck with a durable send queue, as files in one folder:
//
//	argv, in      every call; what every `session send` got on stdin
//	state[.<id>]  the JSON fields of `send-status` (default: landed)
//	both          stdin goes into argv too
//	refuse        the answer to `session send --queue`, with exit 1
//	busy          `--defer-if-busy` gives up: the target is busy for longer than its limit
//	cancel        the outcome of `session queue cancel` (default: cancelled)
type deckFake struct{ dir, bin string }

const deckFakeScript = `#!/bin/sh
D=DIR
case "$*" in
*"session send-status "*)
  all="$*"; id=${all#*send-status }; id=${id%% *}
  st=$(cat $D/state.$id 2>/dev/null || cat $D/state 2>/dev/null || echo '"state":"landed"')
  [ -f $D/msg.$id ] || { echo '{"success":false,"error":"sendqueue: unknown send id"}'; exit 1; }
  echo "{\"send_id\":\"$id\",\"session_id\":\"sid\",\"message\":\"$(cat $D/msg.$id)\",$st}"; exit 0;;
*"session queue list "*)
  out=; for f in $D/msg.*; do [ -f "$f" ] && out="$out,{\"id\":\"${f##*msg.}\",\"enqueued_at\":\"$(date -u -r $f +%Y-%m-%dT%H:%M:%S.%NZ)\"}"; done
  echo "{\"session_id\":\"sid\",\"queue\":[${out#,}]}"; exit 0;;
*"session queue cancel "*)
  echo "$*" >> $D/argv
  echo "{\"outcome\":\"$(cat $D/cancel 2>/dev/null || echo cancelled)\"}"; exit 0;;
*"session redeliver "*)
  echo "$*" >> $D/argv
  cat $D/proof 2>/dev/null || echo '{"outcome":"blocked_unknown","reason":"no_landed_proof"}'; exit 0;;
*"session send "*)
  echo "$*" >> $D/argv
  cat > $D/last; cat $D/last >> $D/in; echo >> $D/in
  [ -f $D/both ] && { cat $D/last; echo; } >> $D/argv
  [ -f $D/refuse ] && { cat $D/refuse; exit 1; }
  case "$*" in *--defer-if-busy*) [ -f $D/busy ] && { echo '{"success":false,"error":"defer-if-busy: target still busy (active) after 5m0s","code":"DEFER_TIMEOUT"}'; exit 1; }; echo '{"success":true,"delivery":"submitted"}'; exit 0;; esac
  n=$(cat $D/n 2>/dev/null || echo 0); n=$((n+1)); echo $n > $D/n
  sed 's/\\/\\\\/g;s/"/\\"/g' $D/last | awk 'NR>1{printf "\\n"}{printf "%s",$0}' > $D/tmp; mv $D/tmp $D/msg.S$n
  [ -f $D/garbled ] && { echo gone; exit 1; }
  echo "{\"success\":true,\"send_id\":\"S$n\",\"session_id\":\"sid\",\"state\":\"queued\"}"; exit 0;;
esac
echo '[]'
`

func newDeckFake(t *testing.T) deckFake {
	t.Helper()
	d := deckFake{dir: t.TempDir()}
	d.bin = filepath.Join(d.dir, "agent-deck")
	if err := os.WriteFile(d.bin, []byte(strings.Replace(deckFakeScript, "DIR", d.dir, 1)), 0o755); err != nil {
		t.Fatal(err)
	}
	return d
}

// put writes one of the files above; "" takes it away.
func (d deckFake) put(name, text string) {
	p := filepath.Join(d.dir, name)
	if text == "" {
		_ = os.Remove(p)
		return
	}
	_ = os.WriteFile(p+".new", []byte(text), 0o600)
	_ = os.Rename(p+".new", p)
}

func (d deckFake) get(name string) string {
	b, _ := os.ReadFile(filepath.Join(d.dir, name))
	return string(b)
}

const busyState = `"state":"submitted","verdict":"delivered","target_status":"running"`

// Tower works for longer than any limit: the answer waits, tower can read its text on griffin, and it
// arrives. Never "failed", never "send it again".
func TestAnswerWaitsForABusyTower(t *testing.T) {
	for name, body := range map[string]string{"typed": typedAnswer, "button": tapTwo} {
		t.Run(name, func(t *testing.T) {
			e := newChoiceEnv(t, `{"success":true}`, 0)
			pm := e.withPush(t)
			e.deck.put("busy", "1")
			e.deck.put("state", busyState)
			if code, out := e.do(body); code != 202 {
				t.Fatalf("HTTP %d %v", code, out)
			}
			var ask struct{ Ask, Text string }
			_ = json.Unmarshal([]byte(body), &ask)
			file := filepath.Join(os.Getenv("DECK_REMOTE_STATE_DIR"), "deck-remote-tower-outbox.json")
			waitUntil(t, "the word that tower is busy", func() bool {
				ev, _ := e.next()
				if ev["type"] == "tower-reply-result" {
					t.Fatalf("a verdict while tower is busy: %v", ev)
				}
				return ev["why"] == "tower is busy"
			})
			st, err := os.Stat(file)
			if err != nil || st.Mode().Perm() != 0o600 {
				t.Fatalf("the waiting text on griffin: %v %v", st, err)
			}
			if b, _ := os.ReadFile(file); !strings.Contains(string(b), ask.Text) || !strings.Contains(string(b), `"tower is busy"`) {
				t.Fatalf("tower cannot read the answer: %s", b)
			}
			if n := pm.listNotifs(10, ""); len(n) != 0 {
				t.Fatalf("a notice for an answer that waits: %+v", n)
			}
			e.deck.put("state", `"state":"landed"`)
			if ev := e.result(t); ev["state"] != "sent" || ev["error"] != nil {
				t.Fatalf("event %v", ev)
			}
			if b, _ := os.ReadFile(file); strings.Contains(string(b), ask.Text) {
				t.Fatalf("delivered, and the text is still there: %s", b)
			}
			if e.sends() != 1 {
				t.Fatalf("%d sends", e.sends())
			}
		})
	}
}

// Every way in which agent-deck says that nothing was typed: it is handed over again, and once only.
func TestAnswerIsHandedOverAgainWhenNothingWasTyped(t *testing.T) {
	for name, c := range map[string]struct{ refuse, state, why string }{
		"tower is not running":      {`{"success":false,"error":"target not running"}`, "", "tower is not running"},
		"agent-deck gave up at 30m": {"", `"state":"failed","reason":"not delivered before the retry budget ran out (9 attempts): menu_open"`, "a question is open in tower's window"},
	} {
		t.Run(name, func(t *testing.T) {
			e := newChoiceEnv(t, "", 0)
			e.deck.put("refuse", c.refuse)
			e.deck.put("state", c.state)
			if code, out := e.do(typedAnswer); code != 202 {
				t.Fatalf("HTTP %d %v", code, out)
			}
			waitUntil(t, c.why, func() bool { ev, _ := e.next(); return ev["why"] == c.why })
			waitUntil(t, "a second try", func() bool { return e.sends() > 1 })
			got, raw := e.read(t, "act")
			if got.Typed[0].State != "waiting" || !strings.Contains(raw, c.why) {
				t.Fatalf("the phone is told %s", raw)
			}
			e.deck.put("refuse", "")
			e.deck.put("state", "")
			if ev := e.result(t); ev["state"] != "sent" {
				t.Fatalf("event %v", ev)
			}
			n := e.sends()
			time.Sleep(20 * e.s.outPace)
			if e.sends() != n {
				t.Fatal("sent again after it arrived")
			}
		})
	}
}

// restart is a new process on the same files. The old one is stopped first.
func (e *choiceEnv) restart(t *testing.T) {
	t.Helper()
	e.s.towerMu.Lock()
	e.s.outbox = []*outItem{} // in memory only
	e.s.towerMu.Unlock()
	waitUntil(t, "the end of the old worker", func() bool {
		e.s.towerMu.Lock()
		defer e.s.towerMu.Unlock()
		return !e.s.outRunning
	})
	e.s.towerMu.Lock()
	e.s.outbox, e.s.typed, e.s.choices, e.s.towerLast = nil, nil, nil, nil
	e.s.towerMu.Unlock()
}

// A restart in each phase: the answer still arrives, one time, with the words of when it was given.
func TestAnswersOutliveARestart(t *testing.T) {
	for _, body := range []string{typedAnswer, tapTwo} {
		for name, c := range map[string]struct {
			state, cut string // cut: what the dead process had not written down
			sends      int
		}{
			"before it was handed over":  {busyState, `"handed"`, 2},
			"its id was never heard":     {busyState, `"send_id"`, 1},
			"typed, tower is still busy": {busyState, "", 1},
		} {
			t.Run(name+"/"+body[8:12], func(t *testing.T) {
				e := newChoiceEnv(t, "", 0)
				pm := e.withPush(t)
				e.deck.put("state", c.state)
				if code, out := e.do(body); code != 202 {
					t.Fatalf("HTTP %d %v", code, out)
				}
				waitUntil(t, "tower is busy", func() bool { ev, _ := e.next(); return ev["why"] == "tower is busy" })
				before, err := os.ReadFile(e.s.outboxPath())
				if err != nil {
					t.Fatal(err)
				}
				e.restart(t)
				var list []map[string]any
				_ = json.Unmarshal(before, &list)
				if c.cut == `"handed"` {
					delete(list[0], "handed")
					delete(list[0], "send_id")
				} else if c.cut != "" {
					delete(list[0], "send_id")
				}
				mustWrite(t, e.s.outboxPath(), jsonStr(list))
				e.s.resumeTowerSends()
				got, raw := e.read(t, "act")
				if strings.Contains(raw, "unknown") || strings.Contains(raw, "failed") || len(got.Typed) == 1 && got.Typed[0].State != "waiting" {
					t.Fatalf("after the restart: %s", raw)
				}
				time.Sleep(10 * e.s.outPace)
				e.deck.put("state", "")
				if ev := e.result(t); ev["state"] != "sent" {
					t.Fatalf("event %v", ev)
				}
				if e.sends() != c.sends || len(pm.listNotifs(10, "")) != 0 {
					t.Fatalf("%d sends, notices %v", e.sends(), pm.listNotifs(10, ""))
				}
				if msg, _ := list[0]["message"].(string); e.deck.get("last") != msg {
					t.Fatalf("another line than the one of the tap: %q %q", e.deck.get("last"), msg)
				}
			})
		}
	}
}

// agent-deck was killed while it took the answer: its own queue says whether it has it.
func TestGarbledHandoverIsLookedUp(t *testing.T) {
	e := newChoiceEnv(t, "", 0)
	e.deck.put("garbled", "1")
	if code, _ := e.do(typedAnswer); code != 202 {
		t.Fatal(code)
	}
	if ev := e.result(t); ev["state"] != "sent" || e.sends() != 1 {
		t.Fatalf("%v, %d sends", ev, e.sends())
	}
}

func TestAnswersArriveInOrder(t *testing.T) {
	e := newChoiceEnv(t, "", 0)
	e.deck.put("state", `"state":"queued","reason":"retrying: composer_blocked","attempts":2`)
	for _, text := range []string{"one", "two", "three"} {
		if code, _ := e.do(jsonStr(m{"ask": "plain", "text": text, "client_id": text})); code != 202 {
			t.Fatal(code)
		}
	}
	waitUntil(t, "the first one waits", func() bool { ev, _ := e.next(); return ev["why"] == "it goes after your earlier answer" })
	time.Sleep(10 * e.s.outPace)
	if e.sends() != 1 {
		t.Fatalf("%d in agent-deck's queue: a failed first one would come after them", e.sends())
	}
	e.deck.put("state", "")
	for range 3 {
		e.result(t)
	}
	in := e.deck.get("in")
	if a, b, c := strings.Index(in, "): one\n"), strings.Index(in, "): two\n"), strings.Index(in, "): three\n"); a < 0 || a > b || b > c || e.sends() != 3 {
		t.Fatalf("order: %s", in)
	}
}

const tapOne = `{"ask":"sync","text":"git sync one","choice_rev":"r1","after":0}`

// While nothing was typed, another button takes the place of the one that waits.
func TestAnotherButtonReplacesTheWaitingOne(t *testing.T) {
	for name, c := range map[string]struct {
		refuse, state, cancel string
		code                  int
		arrives               string
	}{
		"not handed over":          {`{"success":false,"error":"target not running"}`, "", "", 202, "git sync one"},
		"in agent-deck's queue":    {"", `"state":"queued","reason":"retrying: menu_open"`, "", 202, "git sync one"},
		"typed at the same moment": {"", `"state":"queued","reason":"retrying: menu_open"`, "already_sent", 409, "git sync two"},
		"typed, tower is busy":     {"", busyState, "", 409, "git sync two"},
	} {
		t.Run(name, func(t *testing.T) {
			e := newChoiceEnv(t, "", 0)
			e.deck.put("refuse", c.refuse)
			e.deck.put("state", c.state)
			e.deck.put("cancel", c.cancel)
			if code, _ := e.do(tapTwo); code != 202 {
				t.Fatal(code)
			}
			waitUntil(t, "what it waits for", func() bool {
				ev, _ := e.next()
				w, _ := ev["choice"].(m)
				return w != nil && w["state"] == "sending" && (w["swap"] == true) == (name != "typed, tower is busy")
			})
			// a page from before says nothing about what it saw; the same button is the same answer
			for _, b := range []string{strings.Replace(tapOne, `,"after":0`, "", 1), strings.Replace(tapOne, "one", "two", 1)} {
				e.forgetDup()
				if code, out := e.do(b); code != 409 || out["code"] != "already_sent" {
					t.Fatalf("%s: %d %v", b, code, out)
				}
			}
			var code int
			waitUntil(t, "an answer to the second tap", func() bool { code, _ = e.do(tapOne); return code == c.code })
			e.deck.put("refuse", "")
			e.deck.put("state", "")
			ev := e.result(t)
			if ch := ev["choice"].(m); ev["state"] != "sent" || ch["reply"] != c.arrives || ch["over"] != nil {
				t.Fatalf("event %v", ev)
			}
			time.Sleep(10 * e.s.outPace)
			if ev, more := e.next(); more && ev["type"] == "tower-reply-result" {
				t.Fatalf("a second verdict: %v", ev)
			}
			if n := strings.Count(e.deck.get("in"), "): "+c.arrives+"\n"); n < 1 || c.refuse == "" && n != 1 {
				t.Fatalf("arrived %d times: %s", n, e.deck.get("in"))
			}
			if code == 202 {
				if code, out := e.do(tapOne); code != 409 { // a repeat after a lost response
					t.Fatalf("repeat: %d %v", code, out)
				}
			}
		})
	}
}

// A heavy answer that takes the place of a waiting one has a Face ID of its own; without it, or with
// one that does not count, the waiting one stays.
func TestReplacingWithAHeavyAnswerNeedsItsOwnFaceID(t *testing.T) {
	h := newHeavyEnv(t)
	h.s.outPace = time.Second // the next try is not in the middle of what follows
	h.deck.put("refuse", `{"success":false,"error":"target not running"}`)
	first := tap("card heavy")
	first["assertion"] = h.faceID(t, h.tok, h.a, first)
	if code, out := h.post(h.tok, first); code != 202 {
		t.Fatalf("%d %v", code, out)
	}
	waitUntil(t, "a try", func() bool { ev, _ := h.next(); return ev["why"] == "tower is not running" })
	for _, b := range []m{tap("card bare", m{"after": 0}), tap("card bare", m{"after": 0, "assertion": first["assertion"]})} {
		if code, out := h.post(h.tok, b); code != 403 {
			t.Fatalf("%d %v", code, out)
		}
	}
	if w := h.s.choiceSends()["card"]; w.Reply != "card heavy" || w.State != choiceSending || !w.Swap {
		t.Fatalf("the waiting one: %+v", w)
	}
	// refused while the first one is just being handed over; each tap has a Face ID of its own
	waitUntil(t, "the replacement", func() bool {
		b := tap("card bare", m{"after": 0})
		h.pk.clock = h.pk.clock.Add(time.Minute)
		w := h.pk.req("POST", "/api/rc/tower/reply/challenge", h.tok, b)
		if w.Code != 200 {
			return false
		}
		h.a.count++
		b["assertion"] = h.a.get(t, h.pk.options(w))
		code, _ := h.post(h.tok, b)
		return code == 202
	})
	h.deck.put("refuse", "")
	if ev := h.result(t); ev["state"] != "sent" || ev["choice"].(m)["reply"] != "card bare" {
		t.Fatalf("event %v", ev)
	}
	// tower saw no earlier answer: nothing for it to undo
	if last := h.deck.get("last"); !strings.Contains(last, "confirmed with Face ID; journal") {
		t.Fatalf("the line to tower: %s", last)
	}
}

// The ask changes while the answer waits: it arrives with the revision that was answered.
func TestWaitingAnswerKeepsItsRevision(t *testing.T) {
	e := newChoiceEnv(t, "", 0)
	e.deck.put("refuse", `{"success":false,"error":"target not running"}`)
	if code, _ := e.do(tapTwo); code != 202 {
		t.Fatal(code)
	}
	b, _ := os.ReadFile(e.ov)
	mustWrite(t, e.ov, strings.ReplaceAll(string(b), `"r1"`, `"r2"`))
	e.deck.put("refuse", "")
	e.result(t)
	if last := e.deck.get("last"); !strings.Contains(last, "; ask revision r1; journal it") {
		t.Fatalf("the line to tower: %s", last)
	}
}

// What stays unread for longer than agent-deck looks is looked up in the transcript once more.
func TestLateLandingIsFound(t *testing.T) {
	e := newChoiceEnv(t, "", 0)
	e.deck.put("proof", `{"outcome":"landed"}`)
	e.deck.put("state", `"state":"typed","settled":true,"verdict":"unknown","sent_at":"`+time.Now().UTC().Format(time.RFC3339Nano)+`"`)
	if code, _ := e.do(typedAnswer); code != 202 {
		t.Fatal(code)
	}
	if ev := e.result(t); ev["state"] != "sent" || strings.Count(e.deck.get("argv"), "--check-only") != 1 {
		t.Fatalf("%v %s", ev, e.deck.get("argv"))
	}
}

// Files that a crash or a bad disk left behind. The outbox counts for what waits in it; without it
// nobody can say that an answer was not sent.
func TestLostFilesNeverDoubleAnAnswer(t *testing.T) {
	for _, body := range []string{typedAnswer, tapTwo} {
		for name, c := range map[string]struct {
			spoil func(e choiceEnv)
			state string // what the phone is told after the restart
		}{
			"the record is gone":        {func(e choiceEnv) { os.Remove(e.s.typedPath()); os.Remove(e.s.choicesPath()) }, `"wait`},
			"the outbox is not JSON":    {func(e choiceEnv) { _ = os.WriteFile(e.s.outboxPath(), []byte("{"), 0o600) }, `"unknown"`},
			"the outbox cannot be read": {func(e choiceEnv) { _ = os.Chmod(e.s.outboxPath(), 0) }, `"unknown"`},
		} {
			t.Run(name+"/"+body[8:12], func(t *testing.T) {
				if os.Getuid() == 0 && strings.Contains(name, "cannot be read") {
					t.Skip("root reads everything")
				}
				e := newChoiceEnv(t, "", 0)
				e.deck.put("state", busyState)
				if code, _ := e.do(body); code != 202 {
					t.Fatal(code)
				}
				waitUntil(t, "tower is busy", func() bool { ev, _ := e.next(); return ev["why"] == "tower is busy" })
				e.restart(t)
				c.spoil(e)
				e.s.resumeTowerSends()
				_, raw := e.read(t, "act")
				if c.state == `"unknown"` {
					if !strings.Contains(raw, `"state":"unknown"`) || strings.Contains(raw, `"state":"failed"`) {
						t.Fatalf("told: %s", raw)
					}
					if kept, _ := filepath.Glob(e.s.outboxPath() + ".bad-*"); len(kept) != 1 {
						t.Fatalf("the texts are not kept: %v", kept)
					}
					return
				}
				if code, out := e.do(body); code != 409 && out["repeat"] != true {
					t.Fatalf("the same answer again: %d %v", code, out)
				}
				e.deck.put("state", "")
				if ev := e.result(t); ev["state"] != "sent" || e.sends() != 1 {
					t.Fatalf("%v, %d sends", ev, e.sends())
				}
			})
		}
	}
}

// The process dies between the two files while one answer takes the place of another: the new one is
// what the phone sees and what arrives.
func TestCrashWhileReplacing(t *testing.T) {
	e := newChoiceEnv(t, "", 0)
	e.deck.put("refuse", `{"success":false,"error":"target not running"}`)
	if code, _ := e.do(tapTwo); code != 202 {
		t.Fatal(code)
	}
	before, _ := os.ReadFile(e.s.choicesPath())
	waitUntil(t, "the replacement", func() bool { code, _ := e.do(tapOne); return code == 202 })
	e.restart(t)
	b, _ := os.ReadFile(e.s.outboxPath())
	if strings.Contains(string(b), "git sync two") {
		t.Fatalf("both wait: %s", b)
	}
	mustWrite(t, e.s.choicesPath(), string(before))
	e.s.resumeTowerSends()
	if c := e.s.choiceSends()["sync"]; c.Reply != "git sync one" || c.State != choiceSending {
		t.Fatalf("%+v", c)
	}
	e.deck.put("refuse", "")
	if ev := e.result(t); ev["state"] != "sent" || strings.Contains(e.deck.get("last"), "sync two") {
		t.Fatalf("%v %s", ev, e.deck.get("last"))
	}
}

// The title of an ask is cut; a cut inside a character made a line that agent-deck gave back otherwise.
func TestGarbledHandoverOfACutTitle(t *testing.T) {
	e := newChoiceEnv(t, "", 0)
	b, _ := os.ReadFile(e.ov)
	var doc m
	_ = json.Unmarshal(b, &doc)
	for _, a := range doc["waiting"].([]any) {
		a.(m)["text"] = strings.Repeat("a", 78) + "é and more"
	}
	mustWrite(t, e.ov, jsonStr(doc))
	e.deck.put("garbled", "1")
	if code, _ := e.do(typedAnswer); code != 202 {
		t.Fatal(code)
	}
	if ev := e.result(t); ev["state"] != "sent" || e.sends() != 1 || !utf8.ValidString(e.deck.get("last")) {
		t.Fatalf("%v, %d sends", ev, e.sends())
	}
}

// A cancel that gets no clear answer: the refusal says that it still waits and can still be replaced.
func TestRefusedReplacementKeepsTheWaitingOneInSight(t *testing.T) {
	e := newChoiceEnv(t, "", 0)
	e.deck.put("state", `"state":"queued","reason":"retrying: menu_open"`)
	e.deck.put("cancel", "unknown")
	if code, _ := e.do(tapTwo); code != 202 {
		t.Fatal(code)
	}
	waitUntil(t, "why", func() bool { ev, _ := e.next(); return ev["why"] != nil })
	code, out := e.do(tapOne)
	if c, _ := out["choice"].(m); code != 409 || c["reply"] != "git sync two" || c["swap"] != true || c["why"] == nil || c["at"] == nil {
		t.Fatalf("%d %v", code, out)
	}
}

func TestTypedAnswerSettledTwiceKeepsItsFingerprint(t *testing.T) {
	r := typedReply{Text: "yes"}
	r.settle(choiceSent, "")
	r.settle(choiceSent, "")
	if r.Text != "" || !r.says("yes") || r.says("no") {
		t.Fatalf("%+v", r)
	}
}

func waitUntil(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for end := time.Now().Add(8 * time.Second); time.Now().Before(end); time.Sleep(5 * time.Millisecond) {
		if ok() {
			return
		}
	}
	t.Fatal("not seen: " + what)
}

// next is the next event, if there is one.
func (e choiceEnv) next() (map[string]any, bool) {
	select {
	case raw := <-e.events:
		var ev map[string]any
		_ = json.Unmarshal(raw, &ev)
		return ev, true
	default:
		return nil, false
	}
}

// He sees "waiting for tower: <answer> (<why>)": there is always a why once agent-deck has it.
func TestWhyWaitingIsNeverEmpty(t *testing.T) {
	for _, c := range []struct {
		rec  queuedSend
		want string
	}{
		{queuedSend{State: "queued"}, "it is in agent-deck's queue"},
		{queuedSend{State: "typing"}, "it is being typed to tower now"},
		{queuedSend{State: "typed"}, "tower has not read it yet"},
		{queuedSend{State: "queued", Attempts: 2}, "agent-deck cannot hand it over yet"},
		{queuedSend{State: "queued", TargetStatus: "running"}, "tower is busy"},
		{queuedSend{State: "something new"}, "agent-deck gives no reason"},
		{queuedSend{}, "agent-deck gives no reason"},
	} {
		if got := whyWaiting(c.rec); got != c.want {
			t.Errorf("%+v: %q, want %q", c.rec, got, c.want)
		}
	}
}
