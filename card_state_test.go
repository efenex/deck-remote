package main

import (
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

type cardView struct{ ID, PromptID, State, ResolvedBy string }

func (r *promptRig) inbox() []cardView {
	r.t.Helper()
	w := httptest.NewRecorder()
	r.s.handleNotifications(w, httptest.NewRequest("GET", "/api/rc/notifications", nil))
	var got struct{ Notifications []cardView }
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		r.t.Fatal(err)
	}
	return got.Notifications
}

func (r *promptRig) wantCard(i int, state, by, why string) {
	r.t.Helper()
	ns := r.inbox()
	if i >= len(ns) || ns[i].State != state || ns[i].ResolvedBy != by {
		r.t.Fatalf("%s: want card %d %q by %q, got %+v", why, i, state, by, ns)
	}
}

func (r *promptRig) answered(result attentionResponseResult, pane string) {
	target := r.s.responseTarget(r.se.ID, r.probe2ID())
	r.write("pane", pane)
	r.s.afterResponse(r.t.Context(), r.se, target, result)
}

// The attention ID on record, without a fresh read.
func (r *promptRig) probe2ID() string { row, _ := r.s.attn.get(r.se.ID); return row.ID }

func TestCardStateOpenAndClosedBy(t *testing.T) {
	sent := attentionResponseResult{Responded: true, Cleared: true}
	for name, c := range map[string]struct {
		do        func(r *promptRig)
		state, by string
	}{
		"open":     {func(r *promptRig) {}, "open", ""},
		"phone":    {func(r *promptRig) { r.answered(sent, composer(r.t)) }, "closed", closedByPhone},
		"terminal": {func(r *promptRig) { r.show(composer(r.t)) }, "closed", ""},
		"refused":  {func(r *promptRig) { r.answered(attentionResponseResult{}, composer(r.t)) }, "closed", ""},
		"phone, next prompt at once": {func(r *promptRig) {
			r.answered(sent, dialogWithCommand("echo next"))
			r.sweep()
			r.sweep()
			r.t.Helper()
			if ns := r.inbox(); len(ns) != 2 || ns[0].State != "open" {
				r.t.Fatalf("next prompt has no open card: %+v", ns)
			}
			r.s.push.notifs = r.s.push.notifs[:1]
		}, "closed", closedByPhone},
		// Our key went out but the prompt stayed: whoever closed it later is unknown.
		"key had no effect": {func(r *promptRig) {
			r.answered(attentionResponseResult{Responded: true}, claudeDialog)
			r.write("pane", composer(r.t))
			r.probe()
		}, "closed", ""},
		"key unseen, then the terminal": {func(r *promptRig) {
			r.answered(attentionResponseResult{Responded: true}, " \n")
			r.show(composer(r.t))
		}, "closed", ""},
		"key worked, unreadable for a moment": {func(r *promptRig) {
			r.answered(sent, " \n")
			r.show(composer(r.t))
		}, "closed", closedByPhone},
		"ended first, then our reply": {func(r *promptRig) {
			target := r.s.responseTarget(r.se.ID, r.probe2ID())
			r.s.push.resolve(r.se.ID, 9, map[string]bool{target.PromptID: true}, map[string]string{target.PromptID: closedByGone})
			r.s.afterResponse(r.t.Context(), r.se, target, sent)
		}, "closed", closedByGone},
		"swept, key not seen to work": {func(r *promptRig) {
			target := r.s.responseTarget(r.se.ID, r.probe2ID())
			r.show(composer(r.t))
			r.s.afterResponse(r.t.Context(), r.se, target, attentionResponseResult{Responded: true})
		}, "closed", ""},
		"key long ago": {func(r *promptRig) {
			r.answered(sent, " \n")
			for _, o := range r.s.attn.session(r.se.ID).open {
				o.phoneAt = o.phoneAt.Add(-time.Minute)
			}
			r.show(composer(r.t))
		}, "closed", ""},
		"sweep closes it before the reply is noted": {func(r *promptRig) {
			target := r.s.responseTarget(r.se.ID, r.probe2ID())
			r.show(composer(r.t))
			r.s.afterResponse(r.t.Context(), r.se, target, sent)
		}, "closed", closedByPhone},
		"session ended": {func(r *promptRig) {
			r.s.lists.m[r.s.cfg.profile].sessions[0].Status = "stopped"
			r.write("names", "")
			r.sweep()
			r.sweep()
		}, "closed", closedByGone},
		"replaced":   {func(r *promptRig) { r.write("pane", dialogWithCommand("echo other")); r.probe() }, "unconfirmed", ""},
		"unreadable": {func(r *promptRig) { r.show(" \n"); r.age(cardOpenFor) }, "unconfirmed", ""},
		"unlisted": {func(r *promptRig) {
			r.unlist()
			r.sweep()
			r.age(cardOpenFor)
		}, "unconfirmed", ""},
		"restarted": {func(r *promptRig) {
			pm, err := newPushManager(r.se.Path, "")
			if err != nil {
				r.t.Fatal(err)
			}
			r.s.push, r.s.attn = pm, newAttentionCache()
			if err := r.s.initAttention(r.se.Path, time.Now()); err != nil {
				r.t.Fatal(err)
			}
		}, "unconfirmed", ""},
	} {
		t.Run(name, func(t *testing.T) {
			r := newPromptRig(t, "claude")
			r.sweep()
			r.show(claudeDialog)
			c.do(r)
			r.wantCard(0, c.state, c.by, name)
		})
	}
}

// age lets d pass since the session was last read.
func (r *promptRig) age(d time.Duration) {
	c := r.s.attn
	c.mu.Lock()
	defer c.mu.Unlock()
	row := c.m[r.se.ID]
	row.seenAt = row.seenAt.Add(-d)
	c.m[r.se.ID] = row
}

func TestCardStateWithoutIdentity(t *testing.T) {
	r := newPromptRig(t, "claude")
	r.sweep()
	r.s.push.record(pushPayload{SessionID: "elsewhere", Kind: "approval", Title: "script"})
	r.s.push.record(pushPayload{SessionID: r.se.ID, Kind: "reply", Title: "reply"})
	r.wantCard(0, "", "", "a reply has no state")
	r.wantCard(1, "unconfirmed", "", "an external card is never called open")
}

func TestClosedByIsStoredAndPublished(t *testing.T) {
	r := newPromptRig(t, "claude")
	r.sweep()
	r.show(claudeDialog)
	if r.s.push.claimClosed(r.se.ID, attentionInfo{PromptID: r.cards()[0].PromptID}, closedByPhone) != "" {
		t.Fatal("an open card got a closer")
	}
	events := r.s.hub.subscribe()
	defer r.s.hub.unsubscribe(events)
	r.answered(attentionResponseResult{Responded: true, Cleared: true}, composer(t))
	id := r.inbox()[0].ID
	found := false
	for len(events) > 0 {
		var ev struct {
			Type       string
			Resolved   []string
			ResolvedBy map[string]string
		}
		if err := json.Unmarshal(<-events, &ev); err != nil {
			t.Fatal(err)
		}
		found = found || ev.Type == "attention" && len(ev.Resolved) == 1 && ev.ResolvedBy[id] == closedByPhone
	}
	if !found {
		t.Fatal("no event says who closed the card")
	}
	b, err := os.ReadFile(filepath.Join(r.se.Path, "deck-remote-notifications.json"))
	var ns []map[string]any
	if err != nil || json.Unmarshal(b, &ns) != nil || ns[0]["resolvedBy"] != closedByPhone || ns[0]["state"] != nil {
		t.Fatalf("on disk: %s", b)
	}
}

// unlist removes the session from agent-deck's list.
func (r *promptRig) unlist() {
	e := r.s.lists.m[r.s.cfg.profile]
	e.sessions = []sessionInfo{}
	r.s.lists.m[r.s.cfg.profile] = e
}

// Whichever read finds the replacement first, the phone hears about it.
func TestReplacementSeenByProbeIsPublished(t *testing.T) {
	r := newPromptRig(t, "claude")
	r.sweep()
	r.show(claudeDialog)
	r.write("pane", dialogWithCommand("echo other"))
	events := r.s.hub.subscribe()
	defer r.s.hub.unsubscribe(events)
	want := r.probe().PromptID
	var ev struct{ Type, PromptID string }
	if len(events) == 0 || json.Unmarshal(<-events, &ev) != nil || ev.Type != "attention" || ev.PromptID != want {
		t.Fatalf("event %+v, want prompt %s", ev, want)
	}
}
