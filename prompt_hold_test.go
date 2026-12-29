package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const moveReason = `permission-root relocation to "/srv/demo/wt" — a model-supplied worktree outside .claude/worktrees/`

// The layout of a real prompt of Claude Code 2.1.358, with a made-up path.
func worktreeDialog(path string) string {
	return "● Entering worktree(" + path + ")\n\n" + wideBox("Tool use", "Creates an isolated worktree (via git or configured hooks) and switches the session into it",
		"Entering worktree("+path+")", strings.Replace(moveReason, "/srv/demo/wt", path, 1), proceed)
}

// wideBox has the rule above the dialog as wide as the terminal. With a narrow one the
// start is not certain, and no such dialog is held whatever it says.
func wideBox(heading, about, request, reason, question string) string {
	return strings.Replace(claudeBox(heading, about, request, reason, question), strings.Repeat("─", 60), strings.Repeat("─", 200), 1)
}

type holdRig struct{ *retryRig }

func newHoldRig(t *testing.T, codes ...int) *holdRig {
	r := &holdRig{newRetryRig(t, codes...)}
	r.s.push.holdKinds = map[string]bool{holdWorktree: true}
	return r
}

// at moves the clock to d after the last show and settles whatever is due then.
func (r *holdRig) at(d time.Duration) {
	r.t.Helper()
	select {
	case <-r.s.releaseHolds(context.Background(), func() time.Time { return r.now.Add(d) }):
	case <-time.After(20 * time.Second):
		r.t.Fatal("a release hangs")
	}
}

func (r *holdRig) hold(i int) promptHold {
	r.t.Helper()
	ns := r.s.push.listNotifs(20, "")
	if i >= len(ns) || ns[i].Hold == nil {
		r.t.Fatalf("card %d of %d has no hold", i, len(ns))
	}
	return *ns[i].Hold
}

func (r *holdRig) claim(grant string) string {
	_, why := r.s.push.claimHold(r.se.ID, r.probe().PromptID, grant)
	return why
}

func TestHoldThenSendOnce(t *testing.T) {
	r := newHoldRig(t)
	r.show(worktreeDialog("/srv/demo/wt"))
	r.want(0, "held")
	if ns := r.cards(); len(ns) != 1 || r.s.cardWire(r.s.push.notifs[0]).State != "open" {
		t.Fatalf("the card must be there at once, and open: %+v", ns)
	}
	r.at(89 * time.Second)
	r.want(0, "before 90 s")
	r.at(90 * time.Second)
	r.want(1, "after 90 s")
	r.at(10 * time.Minute)
	r.later(10 * time.Minute)
	r.want(1, "never twice")
	if h := r.hold(0); h.End != holdSent {
		t.Fatalf("%+v", h)
	}
	if !r.probe().Pending {
		t.Fatal("the hold answered the prompt")
	}
}

func TestHoldOffByDefault(t *testing.T) {
	r := newHoldRig(t)
	r.s.push.holdKinds = parseHoldKinds("")
	r.show(worktreeDialog("/srv/demo/wt"))
	r.want(1, "no kind in the config")
	if r.s.push.notifs[0].Hold != nil || r.claim("g") == "" {
		t.Fatal("a hold without a config")
	}
	got := parseHoldKinds(" worktree, delete files,rm,, *")
	if len(got) != 1 || !got[holdWorktree] {
		t.Fatalf("the config can only name known kinds: %v", got)
	}
}

// The rows of a real prompt (testdata) are held; the other tests use the same rows.
func TestHoldRealCapture(t *testing.T) {
	r := newHoldRig(t)
	pane := mustRead(t, "testdata/claude/permission-worktree.txt")
	r.show(pane)
	r.want(0, "held")
	rows := func(s string) string {
		return strings.Join(strings.Fields(strings.NewReplacer("─", "", "╌", "").Replace(s)), " ")
	}
	if a, b := rows(pane), rows(worktreeDialog("/srv/demo/.claude/worktrees/wt")); a != b {
		t.Fatalf("worktreeDialog is not what Claude Code draws:\n%s\n%s", a, b)
	}
}

// Must-fail: a prompt of another kind is never held, nor is this one with anything
// in it that is not known.
func TestHoldNeverOtherKinds(t *testing.T) {
	path := "/srv/demo/wt"
	wt := worktreeDialog(path)
	const req, foot = "\n │ Entering worktree(/srv/demo/wt)\n", " tab to amend"
	with := func(old, new string) string {
		if strings.Count(wt, old) != 1 {
			t.Fatalf("%q is not in the dialog once", old)
		}
		return strings.Replace(wt, old, new, 1)
	}
	const countdown = " ⚠ Claude Code will automatically block this request in 1:40, to avoid holding up an unattended session\n\n"
	key := `/srv/demo/.env.service resolves through a symlink to /srv/shared/.env.service, which is outside the allowed directories`
	for name, pane := range map[string]string{
		"rm":                    wideBox("Bash command", "Clean up", "rm -r /srv/demo", "Dangerous rm operation on critical path: /srv/demo", proceed),
		"key file":              wideBox("Bash command", "Look", "cat .env.service", key, proceed),
		"network":               strings.Replace(wideBox("Fetch", "site", "https://example.test/", "", "Do you want to allow Claude to fetch this content?"), "   2. No", "   2. Yes, allow always\n   3. No", 1),
		"edit":                  wideBox("Edit file", "x.go", "- a\n+ b", "", "Do you want to make this edit to x.go?"),
		"bash":                  claudeDialog,
		"unknown tool":          wideBox("Tool use", "Some server", "pay(1)", "", proceed),
		"other heading":         with("\n Tool use\n", "\n Bash command\n"),
		"row under the heading": with("\n Tool use\n", "\n Tool use\n │ This costs $5\n"),
		"row above the heading": with("\n Tool use\n", "\n Careful\n Tool use\n"),
		"row under the tool":    with("the session into it\n", "the session into it\n │ for $5\n"),
		"other request":         with(req, "\n │ pay(5)\n"),
		"request and more":      with(req, req+" │ and pay(5)\n"),
		"other reason":          with(" — a model-supplied worktree outside .claude/worktrees/", " — a folder outside the project"),
		"no reason":             with(strings.Replace(moveReason, "/srv/demo/wt", path, 1), ""),
		"a reason before":       with(" │ permission-root", " │ Costs money\n │ permission-root"),
		"a reason more":         with("outside .claude/worktrees/\n", "outside .claude/worktrees/\n │ and it runs a hook\n"),
		"other question":        with(proceed, "Do you want to proceed and spend money?"),
		"another option":        with("   2. No", "   2. Yes, and don't ask again\n   3. No"),
		"half-typed amendment":  with("1. Yes", "1. Yes, and also"),
		"quoted by the model":   wideBox("Tool use", moveReason, moveReason+"\n"+rule+"\n"+moveReason, "", proceed),
		"countdown":             with("\n "+proceed, "\n"+countdown+" "+proceed),
		"other countdown":       with("\n "+proceed, "\n This request is denied in 45s\n\n "+proceed),
		"warning at the end":    with(foot, " This request is denied in 45s\n"+foot),
		"no lower edge":         wt[:strings.Index(wt, foot)],
		"rows left out":         with(req, req+" │ … +12 lines\n"),
	} {
		t.Run(name, func(t *testing.T) {
			if d := readClaudeDialog(pane); d.whole == (name == "no lower edge" || name == "rows left out") {
				t.Fatalf("the fixture is not what it says: %+v", d)
			}
			r := newHoldRig(t)
			r.show(pane)
			r.want(1, "goes out at once")
			if n := r.s.push.notifs[0]; n.Hold != nil {
				t.Fatalf("held: %+v", n.Hold)
			}
		})
	}
	t.Run("a folder in OpenCode", func(t *testing.T) { // the notification has the same words
		oc := fakeOpencode{}
		r := &holdRig{retryRigFor(t, "opencode")}
		r.s.push.holdKinds = map[string]bool{holdWorktree: true}
		oc.sessions = []ocSession{mkOcSession("ses_b", r.se.Path, time.Unix(100, 0))}
		r.s.oc.http.Transport = fixtureTransport{oc.handler(t)}
		r.sweep()
		oc.perms = []ocPermission{{ID: "folder", Action: "external_directory"}}
		r.sweep()
		r.sweep()
		r.want(1, "goes out at once")
		n := r.s.push.notifs[len(r.s.push.notifs)-1]
		if n.AttentionID != "folder" || !strings.Contains(n.Body, kindFolder) || n.Hold != nil {
			t.Fatalf("%+v", n)
		}
	})
	if claudeHoldKind(claudeDialogText{text: readClaudeDialog(wt).text, anchored: true}, false) != "" {
		t.Fatal("held although rows are left out")
	}
}

// A terminal that wraps the rows does not change what the prompt is.
func TestHoldKindWrapped(t *testing.T) {
	r := newHoldRig(t)
	wt := worktreeDialog("/srv/demo/wt")
	r.show(strings.Replace(strings.Replace(wt, " — a model", " —\n │ a model", 1), `"/srv/demo/`, "\"/srv/demo\n │  /", 1))
	r.want(0, "held")
}

// A countdown that starts later, or a request that slides out of sight, ends the wait.
func TestHoldEndsWhenItMayNotWait(t *testing.T) {
	for _, claimed := range []bool{false, true} {
		r := newHoldRig(t)
		wt := worktreeDialog("/srv/demo/wt")
		r.show(wt)
		if claimed && r.claim("g") != "" {
			t.Fatal("claim")
		}
		r.at(5 * time.Second)
		r.want(0, "held")
		r.promptRig.show(strings.Replace(wt, "\n "+proceed, "\n ⚠ Claude Code will automatically block this request in 1:40, to avoid holding up an unattended session\n\n "+proceed, 1))
		if n := len(r.cards()); n != 1 {
			t.Fatalf("%d cards: the countdown is no other prompt", n)
		}
		r.at(12 * time.Second)
		r.want(1, "at once")
	}
}

func TestHoldAnsweredMeansNoPush(t *testing.T) {
	for _, mode := range []string{"swept", "last look", "session ended"} {
		t.Run(mode, func(t *testing.T) {
			r := newHoldRig(t)
			r.show(worktreeDialog("/srv/demo/wt"))
			r.write("pane", composer(t))
			d := 90 * time.Second // nobody has seen the answer yet: the last look finds it
			switch mode {
			case "swept":
				r.sweep()
				d = 7 * time.Second // the line is there soon, not after 90 s
			case "session ended":
				r.s.push.resolve(r.se.ID, 1, map[string]bool{r.cards()[0].PromptID: true}, map[string]string{r.cards()[0].PromptID: closedByGone})
			}
			r.at(d)
			r.at(time.Hour)
			r.later(time.Hour)
			r.want(0, mode)
			if h := r.hold(0); h.End != holdClosed || strings.Count(r.logs.String(), "hold: not sent") != 1 {
				t.Fatalf("%+v\n%s", h, r.logs)
			}
		})
	}
}

// Must-pass: he opens the app before the 90 s and approves the held prompt there.
func TestHoldApprovedFromThePhone(t *testing.T) {
	r := newHoldRig(t)
	r.show(worktreeDialog("/srv/demo/wt"))
	r.write("next", composer(t))
	keys, res := approveKeys(t, r.promptRig, `cp next pane`)
	if len(keys) != 1 || !strings.Contains(keys[0], "--text 1 ") || !res.Cleared {
		t.Fatalf("keys %q %+v", keys, res)
	}
	r.sweep()
	r.at(90 * time.Second)
	r.want(0, "answered from the phone")
	if n := r.s.push.notifs[0]; n.ResolvedBy != closedByPhone || n.Hold.End != holdClosed {
		t.Fatalf("%+v %+v", n, n.Hold)
	}
}

// Must-fail: a changed prompt in the same session is a new one with its own clock.
func TestHoldChangedPromptHasItsOwnClock(t *testing.T) {
	r := newHoldRig(t)
	r.show(worktreeDialog("/srv/demo/one"))
	first := r.now
	if why := r.claim("g"); why != "" {
		t.Fatal(why)
	}
	r.write("pane", worktreeDialog("/srv/demo/two"))
	r.sweep()
	r.sweep()
	if len(r.cards()) != 2 {
		t.Fatalf("%d cards", len(r.cards()))
	}
	// The second one appears 60 s later.
	second := r.s.push.notifs[1]
	if !r.s.push.holds[second.ID].since.After(r.s.push.holds[r.s.push.notifs[0].ID].since) {
		t.Fatal("it took the first one's clock along")
	}
	r.s.push.holds[second.ID].since = first.Add(60 * time.Second)
	if second.Hold.Grant != "" {
		t.Fatal("it took the first one's claim along")
	}
	r.at(149 * time.Second)
	r.want(0, "the second one waits its own 90 s")
	r.at(150 * time.Second)
	r.want(1, "its own 90 s are over")
	r.write("pane", composer(t))
	r.sweep()
	r.at(time.Hour)
	r.want(1, "both are over")
	if a, b := r.hold(1), r.hold(0); a.End != holdClosed || b.End != holdSent {
		t.Fatalf("%+v %+v", a, b)
	}
}

// Another prompt took its place, and nothing proves that the first one is gone. It is not
// on the screen, so it does not ring at 90 s; if it comes back it does at once, and
// at 3 minutes it does anyhow.
func TestHoldCovered(t *testing.T) {
	for _, back := range []bool{true, false} {
		r := newHoldRig(t)
		first := worktreeDialog("/srv/demo/one")
		r.show(first)
		r.write("pane", claudeDialog)
		r.sweep()
		r.sweep()
		r.want(1, "the other prompt went out at once")
		r.at(90 * time.Second)
		if due := r.s.push.dueHolds(r.now.Add(120 * time.Second)); len(due) != 0 {
			t.Fatal("a covered prompt is read again every second")
		}
		r.at(170 * time.Second)
		r.want(1, "the first one is covered")
		if back {
			r.write("pane", first)
			r.sweep()
			r.at(171 * time.Second)
			r.want(2, "back on the screen: it goes out at once")
		}
		r.at(holdMax - holdRead - holdTick)
		r.want(2, "never longer than 3 minutes")
		r.at(time.Hour)
		r.want(2, "once")
	}
}

// What covers it has no card of its own, so nobody has been told of anything: send.
func TestHoldCoveredWithoutACard(t *testing.T) {
	r := newHoldRig(t)
	r.show(worktreeDialog("/srv/demo/wt"))
	r.write("pane", claudeDialog)
	r.at(90 * time.Second)
	r.want(1, "in doubt")
}

// The same request at another width has another card, but the same clock, claim and push.
func TestHoldResizeKeepsTheClock(t *testing.T) {
	for _, claimed := range []bool{false, true} {
		r := newHoldRig(t)
		wt := worktreeDialog("/srv/demo/wt")
		narrow := strings.Replace(wt, " — a model-supplied", "\n │  — a model-supplied", 1)
		r.show(wt)
		if claimed && r.claim("g") != "" {
			t.Fatal("claim")
		}
		r.write("pane", narrow)
		r.sweep()
		r.sweep()
		if len(r.cards()) != 2 {
			t.Fatalf("%d cards", len(r.cards()))
		}
		if a, b := r.hold(1), r.hold(0); a != b {
			t.Fatalf("%+v %+v", a, b)
		}
		if claimed && r.claim("again") != "already claimed" {
			t.Fatal("claimed twice")
		}
		r.at(90 * time.Second)
		if claimed {
			r.want(0, "the claim holds for both cards")
			r.at(holdMax - holdRead - holdTick)
		}
		r.want(1, "one push for one request")
		r.write("pane", wt) // and back
		r.sweep()
		r.sweep()
		r.at(time.Hour)
		r.want(1, "still one")
		if a, b := r.hold(1), r.hold(0); a.End != holdSent || b.End != holdSent {
			t.Fatalf("%+v %+v", a, b)
		}
	}
}

// The clock starts when the prompt is first read, not when it gets its card.
func TestHoldClockStartsAtFirstSight(t *testing.T) {
	r := newHoldRig(t)
	r.show(claudeDialog)
	r.write("pane", worktreeDialog("/srv/demo/wt"))
	r.sweep()
	if len(r.cards()) != 1 {
		t.Fatal("under another open card it has to settle first")
	}
	seen := time.Now()
	r.sweep()
	id := r.s.push.notifs[1].ID
	if h := r.s.push.holds[id]; h == nil || h.since.IsZero() || !h.since.Before(seen) {
		t.Fatalf("%+v, first seen before %s", h, seen)
	}
}

func TestClaimLastsUntilThreeMinutes(t *testing.T) {
	r := newHoldRig(t)
	r.show(worktreeDialog("/srv/demo/wt"))
	r.at(80 * time.Second)
	if why := r.claim("some-grant"); why != "" {
		t.Fatal(why)
	}
	if n := r.s.push.notifs[0]; n.Hold.Grant != "some-grant" || n.Hold.Until < n.At+179_000 || n.Hold.Until > n.At+181_000 {
		t.Fatalf("%+v at %d", n.Hold, n.At)
	}
	r.at(170 * time.Second)
	r.want(0, "claimed")
	if why := r.claim("other-grant"); why != "already claimed" {
		t.Fatalf("second claim: %q", why)
	}
	if h := r.hold(0); h.Grant != "some-grant" {
		t.Fatalf("%+v", h)
	}
	r.at(holdMax - holdRead - holdTick) // the look and the tick still fit in
	r.want(1, "before the 3 minutes are over")
	if why := r.claim("again"); why == "" {
		t.Fatal("claimed after the push")
	}
	r.at(time.Hour)
	r.want(1, "once")
	if strings.Contains(string(cardPayload(r.s.push.notifs[0]).wireBody()), "grant") {
		t.Fatal("the grant goes to the push service")
	}
}

func TestClaimOnlyWhatIsHeld(t *testing.T) {
	r := newHoldRig(t)
	if why := r.claim("g"); why == "" {
		t.Fatal("claimed nothing")
	}
	r.show(claudeDialog)
	if why := r.claim("g"); why == "" {
		t.Fatal("claimed a prompt that is not held")
	}
	r.show(composer(t))
	r.show(worktreeDialog("/srv/demo/wt"))
	r.write("pane", composer(t))
	prompt := r.cards()[0].PromptID
	r.sweep()
	if _, why := r.s.push.claimHold(r.se.ID, prompt, "g"); why == "" {
		t.Fatal("claimed a closed prompt")
	}
	r.show(worktreeDialog("/srv/demo/wt"))
	id := r.s.push.notifs[len(r.s.push.notifs)-1].ID
	r.write("pane", dialogWithCommand("echo on top"))
	r.sweep()
	r.sweep()
	if why := r.claim("g"); why == "" {
		t.Fatal("claimed a prompt that another one covers")
	}
	r.show(worktreeDialog("/srv/demo/wt"))
	r.s.push.holds[id].busy = true
	if why := r.claim("g"); why == "" {
		t.Fatal("claimed while the push is on its way")
	}
}

// After a restart every held prompt goes out at once, claimed or not, also when the
// hold has been switched off meanwhile.
func TestHoldRestartSendsAtOnce(t *testing.T) {
	for _, claimed := range []bool{false, true} {
		r := newHoldRig(t)
		r.show(worktreeDialog("/srv/demo/wt"))
		if claimed && r.claim("g") != "" {
			t.Fatal("claim")
		}
		r.restart()
		r.at(0)
		r.want(1, "at once")
		r.restart()
		r.at(time.Hour)
		r.want(1, "once")
	}
	// Answered while the service was down.
	r := newHoldRig(t)
	r.show(worktreeDialog("/srv/demo/wt"))
	r.write("pane", composer(t))
	r.restart()
	r.at(0)
	r.want(0, "answered meanwhile")
}

// The restart comes when the push queue is on disk and the card still says "held".
func TestHoldRestartBetweenTheTwoFiles(t *testing.T) {
	r := newHoldRig(t)
	r.show(worktreeDialog("/srv/demo/wt"))
	before := mustRead(t, r.s.push.notifPath)
	r.apple.codes["/a"] = []int{503, 201}
	r.at(90 * time.Second)
	r.want(1, "first attempt")
	mustWrite(t, r.s.push.notifPath, before)
	r.restart()
	r.at(0)
	r.want(1, "the queue has it already")
	r.later(100 * time.Second)
	r.want(2, "and sends it")
}

func TestHoldShutdownKeepsIt(t *testing.T) {
	r := newHoldRig(t)
	r.show(worktreeDialog("/srv/demo/wt"))
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	<-r.s.releaseHolds(ctx, func() time.Time { return r.now.Add(time.Hour) })
	r.want(0, "shutting down")
	next, err := newPushManager(r.se.Path, "")
	if err != nil || len(next.dueHolds(time.Now())) != 1 {
		t.Fatalf("the next start does not send it: %v %+v", err, next.holds)
	}
}

// Must-fail: a hold never outlives its time, whatever fails.
func TestHoldFailsTowardsThePhone(t *testing.T) {
	for _, mode := range []string{"unreadable", "tmux down", "unlisted", "hangs", "hangs for ever", "store"} {
		t.Run(mode, func(t *testing.T) {
			r := newHoldRig(t)
			if mode == "store" { // a restart would forget it, so it is not held at all
				r.s.push.notifPath = filepath.Join(r.se.Path, "nowhere", "x.json")
			}
			r.show(worktreeDialog("/srv/demo/wt"))
			switch mode {
			case "store":
				r.want(1, "not held")
				return
			case "unreadable":
				r.write("pane", " \n")
			case "tmux down":
				r.write("fault", "")
				_ = os.Remove(filepath.Join(r.se.Path, "pane"))
			case "unlisted":
				r.unlist()
			case "hangs": // another reader has the session and does not let go
				a := r.s.attn.session(r.se.ID)
				a.gate <- struct{}{}
				defer a.unlock()
			case "hangs for ever": // this wait does not listen to a context
				r.s.tmux.mu.Lock()
				defer r.s.tmux.mu.Unlock()
			}
			start := time.Now()
			r.at(90 * time.Second)
			r.want(1, mode)
			if d := time.Since(start); d > holdRead+2*time.Second {
				t.Fatalf("the last look took %s", d)
			}
		})
	}
}

func TestHoldBelievesEitherClock(t *testing.T) {
	if eitherClock(holdWait, holdWait-1, holdWait-1) {
		t.Fatal("too soon")
	}
	if !eitherClock(holdWait, holdWait, -time.Hour) {
		t.Fatal("the wall clock was set back")
	}
	if !eitherClock(holdWait, time.Second, holdWait) {
		t.Fatal("the machine slept")
	}
}

// One session that cannot be read, or a slow push service, delays no other prompt.
func TestHoldsDoNotWaitForEachOther(t *testing.T) {
	r := newHoldRig(t)
	r.show(worktreeDialog("/srv/demo/wt"))
	info := r.s.attn.m[r.se.ID]
	info.PromptID = "other"
	r.s.push.record(pushPayload{Title: "other", SessionID: "other", Kind: "approval", prompt: info})
	stuck := make(chan struct{})
	first := make(chan struct{}, 1)
	r.apple.hook = func(string) {
		select {
		case first <- struct{}{}:
			<-stuck
		default:
		}
	}
	start, all := time.Now(), make(chan struct{})
	go func() {
		<-r.s.releaseHolds(context.Background(), func() time.Time { return r.now.Add(91 * time.Second) })
		close(all)
	}()
	for ; r.apple.count("/a") < 2; time.Sleep(10 * time.Millisecond) {
		if time.Since(start) > 8*time.Second {
			close(stuck)
			t.Fatal("the second prompt waits for the first one's push")
		}
	}
	close(stuck)
	<-all
}

// Notifications go off while it waits, and on again: then it goes out, unless it is over.
func TestHoldWaitsForQuietHoursToEnd(t *testing.T) {
	for _, answered := range []bool{false, true} {
		r := newHoldRig(t)
		r.show(worktreeDialog("/srv/demo/wt"))
		r.s.push.setPrefs(pushPrefs{Approve: false})
		r.at(90 * time.Second)
		r.at(time.Hour)
		r.want(0, "switched off")
		if due := r.s.push.dueHolds(r.now.Add(time.Hour)); len(due) != 0 {
			t.Fatal("while they are off the session is read again every second")
		}
		if answered {
			r.write("pane", composer(t))
			r.sweep()
			r.at(time.Hour)
			if h := r.hold(0); h.End != holdClosed {
				t.Fatalf("%+v", h)
			}
		}
		r.s.push.setPrefs(pushPrefs{Approve: true})
		r.at(time.Hour)
		if answered {
			r.want(0, "over")
		} else {
			r.want(1, "on again")
		}
	}
}

// Nobody can read the session, and one phone's push service is slow: the other one
// gets it all the same.
func TestHoldReachesEveryDevice(t *testing.T) {
	old := firstRoundMax
	firstRoundMax = 0
	defer func() { firstRoundMax = old }()
	r := newHoldRig(t)
	r.s.push.addSub(testSub(t, r.apple.URL+"/b"))
	r.show(worktreeDialog("/srv/demo/wt"))
	r.write("pane", " \n")
	r.at(90 * time.Second)
	if a, b := r.apple.count("/a"), r.apple.count("/b"); a != 1 || b != 1 {
		t.Fatalf("%d and %d sends, want one each", a, b)
	}
}

// A prompt that is there when the service starts gets a card without a push, as before.
func TestHoldNotForTheFirstLook(t *testing.T) {
	r := newHoldRig(t)
	r.s.attn, r.seen = newAttentionCache(), map[string]*sessWatch{}
	r.show(worktreeDialog("/srv/demo/wt"))
	r.at(time.Hour)
	r.want(0, "baseline")
	if n := r.s.push.notifs[0]; n.Hold != nil {
		t.Fatalf("%+v", n.Hold)
	}
}

// --- the claim's right ---

func claimServer(t *testing.T) (*holdRig, func(method, path, tok, login, remote, body string) *httptest.ResponseRecorder) {
	r := newHoldRig(t)
	r.s.cfg.towerOperator, r.s.cfg.token = "op@example.com", "shared"
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(200) }))
	t.Cleanup(upstream.Close)
	u, _ := url.Parse(upstream.URL)
	r.s.proxy = newServer(config{token: "shared", homeDir: r.se.Path}, u).proxy
	h := r.s.routes()
	return r, func(method, path, tok, login, remote, body string) *httptest.ResponseRecorder {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second) // a stream would never end
		defer cancel()
		req := httptest.NewRequest(method, path, strings.NewReader(body)).WithContext(ctx)
		req.Header.Set("Authorization", "Bearer "+tok)
		if login != "" {
			req.Header.Set("Tailscale-User-Login", login)
		}
		req.RemoteAddr = remote
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		return w
	}
}

const claimPath, here = "/api/rc/attention/claim", "127.0.0.1:1"

// Must-fail: the claim's token answers nothing and reads nothing, even with the
// operator's identity; and no other token can claim.
func TestClaimRight(t *testing.T) {
	r, do := claimServer(t)
	_, claim, err := r.s.tokens.mint("tower", "claim")
	if err != nil {
		t.Fatal(err)
	}
	_, act, _ := r.s.tokens.mint("phone", "act", "run:mut")
	_, ro, _ := r.s.tokens.mint("ro")
	for _, mix := range [][]string{{"claim", "act"}, {"doc", "claim"}} {
		if _, _, err := r.s.tokens.mint("both", mix...); err == nil {
			t.Fatalf("minted %v", mix)
		}
	}
	r.show(worktreeDialog("/srv/demo/wt"))
	calls := r.keys()

	targets := append([]string{"POST /api/rc/ws/ticket", "POST /api/sessions/x/send", "GET /api/sessions", "GET /api/rc/sessions", "GET /api/rc/history?id=x",
		"GET /api/rc/attention?id=x", "GET /api/rc/notifications", "GET /api/rc/events", "POST /api/rc/push/notify", "POST /api/rc/push/subscribe", "POST /api/rc/push/prefs",
		"POST /api/rc/devices/mint", "POST /api/rc/tower/act", "POST /api/rc/passkey/enrol-code", "GET /api/rc/doc?path=x"}, typedPaths...)
	attention, _ := json.Marshal(attentionResponseRequest{SessionID: r.se.ID, AttentionID: r.probe().ID, Action: "approve-once"})
	for _, target := range targets {
		method, path, _ := strings.Cut(target, " ")
		if w := do(method, path, claim, "op@example.com", here, string(attention)); w.Code != 401 && w.Code != 403 {
			t.Errorf("%s with the claim right: HTTP %d", target, w.Code)
		}
	}

	body := `{"session":"` + r.se.ID + `","grant":"some-grant"}`
	for name, c := range map[string]struct{ tok, login, remote string }{
		"phone": {act, "op@example.com", here}, "read-only": {ro, "", here}, "shared": {"shared", "", here}, "none": {"", "", here},
		"through serve": {claim, "op@example.com", here}, "from the network": {claim, "", "100.64.0.9:1"},
	} {
		if w := do("POST", claimPath, c.tok, c.login, c.remote, body); w.Code != 403 {
			t.Errorf("%s: HTTP %d", name, w.Code)
		}
	}
	if w := do("POST", claimPath+"?token="+claim, "", "", here, body); w.Code != 403 {
		t.Errorf("token in the address: HTTP %d", w.Code)
	}
	if r.hold(0).Grant != "" {
		t.Fatal("a refused claim counted")
	}
	for bad, want := range map[string]int{`{"session":"nobody","grant":"g"}`: 404, `{"session":"` + r.se.ID + `","grant":"a b\n"}`: 400, `{"grant":"g"}`: 400, `[]`: 400} {
		if w := do("POST", claimPath, claim, "", here, bad); w.Code != want {
			t.Errorf("%s: HTTP %d, want %d", bad, w.Code, want)
		}
	}
	if w := do("POST", claimPath, claim, "", here, body); w.Code != 200 {
		t.Fatalf("claim: HTTP %d %s", w.Code, w.Body)
	}
	if w := do("POST", claimPath, claim, "", here, body); w.Code != 409 {
		t.Fatalf("second claim: HTTP %d %s", w.Code, w.Body)
	}
	if keys, _ := os.ReadFile(calls); !r.probe().Pending || len(keys) != 0 {
		t.Fatalf("the claim answered the prompt: %q", keys)
	}
}

// The claim, the sweep and the release at the same moment (run with -race).
func TestHoldConcurrently(t *testing.T) {
	r := newHoldRig(t)
	r.show(worktreeDialog("/srv/demo/wt"))
	prompt := r.probe().PromptID
	done := make(chan int, 8)
	for i := range 8 {
		go func() {
			ok := 0
			if i%2 == 0 {
				if _, why := r.s.push.claimHold(r.se.ID, prompt, "g"); why == "" {
					ok = 1
				}
			} else {
				<-r.s.releaseHolds(context.Background(), func() time.Time { return r.now.Add(time.Hour) })
				_, _ = json.Marshal(r.s.push.listNotifs(5, ""))
				r.s.sweep(context.Background(), map[string]*sessWatch{}, true)
			}
			done <- ok
		}()
	}
	claims := 0
	for range 8 {
		claims += <-done
	}
	r.want(1, "one push")
	if claims > 1 {
		t.Fatalf("%d claims", claims)
	}
}
