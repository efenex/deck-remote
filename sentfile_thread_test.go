package main

import (
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// The thread shows messages from before a /clear; here it shows their file cards too, and it does not
// wait for a disk that does not answer.

func cardIDs(cards []sentCard) string {
	var ids []string
	for _, c := range cards {
		ids = append(ids, strings.TrimPrefix(c.ID, "toolu_"))
	}
	return strings.Join(ids, " ")
}

func TestThreadCardsFromBeforeAClear(t *testing.T) {
	f := newClearFixture(t)
	f.send("toolu_A", "a.txt", "one")
	f.next("cid-2", derivedLine("cid-2", "clear", "cid-1"))
	f.send("toolu_B", "b.txt", "two")
	f.next("cid-3", derivedLine("cid-3", "clear", "cid-2"))
	f.send("toolu_C", "c.txt", "three")
	cards := f.s.sentCards(t.Context(), f.session(), 1)
	if got := cardIDs(cards); got != "A B C" {
		t.Fatalf("cards %q, want the oldest first: A B C", got)
	}
	for _, c := range cards {
		if sf := c.Files[0]; !sf.Openable || sf.Why != "" || c.Host == "" {
			t.Errorf("%s: %+v", c.ID, sf)
		}
		f.wantDownload(c.ID, map[string]string{"toolu_A": "one", "toolu_B": "two", "toolu_C": "three"}[c.ID])
	}
	// No older message in sight: nothing from before the /clear.
	if got := cardIDs(f.s.sentCards(t.Context(), f.session(), 0)); got != "C" {
		t.Errorf("without older messages: %q", got)
	}
	// Older than the oldest message that is shown: not looked for.
	if got := cardIDs(f.s.sentCards(t.Context(), f.session(), time.Now().Unix()+10)); got != "C" {
		t.Errorf("cards older than the first message: %q", got)
	}
	// A file that is gone says so, as everywhere.
	if err := os.Remove(filepath.Join(f.root, "a.txt")); err != nil {
		t.Fatal(err)
	}
	if sf := f.s.sentCards(t.Context(), f.session(), 1)[0].Files[0]; sf.Openable || sf.Why != sentGone {
		t.Errorf("gone: %+v", sf)
	}
}

// A card offers a button only when the open call would take it. That call wants this server's own inbox entry.
func TestThreadCardsFromBeforeAClearOpenOnlyWhatTheOpenCallOpens(t *testing.T) {
	f := newClearFixture(t)
	f.send("toolu_A", "a.txt", "one")
	f.send("toolu_B", "b.txt", "two")
	f.next("cid-2", derivedLine("cid-2", "clear", "cid-1"))
	f.s.push.notifs = f.s.push.notifs[:1] // one entry has left the inbox
	kept := f.s.push.notifs[0].File.ID
	cards := f.s.sentCards(t.Context(), f.session(), 1)
	if len(cards) != 2 {
		t.Fatalf("cards: %+v", cards)
	}
	for _, c := range cards {
		sf := c.Files[0]
		code := sentOpen(t, f.s, f.tok, c.ID, 0).Code
		if sf.Openable != (c.ID == kept) || (code == 200) != sf.Openable {
			t.Errorf("%s: button %v, the open call says %d", c.ID, sf.Openable, code)
		}
		if !sf.Openable && sf.Why != sentNoEntry {
			t.Errorf("%s says %q", c.ID, sf.Why)
		}
	}
	// A fork, a resume and the like come from another session: none of its cards.
	for _, via := range []string{"fork", "resume", "subprocess", "compact", ""} {
		f.next("cid-3"+via, derivedLine("cid-3"+via, via, "cid-1"))
		if got := cardIDs(f.s.sentCards(t.Context(), f.session(), 1)); got != "" {
			t.Errorf("via %q: %q", via, got)
		}
	}
	// Links in a circle end.
	f.next("cid-8", derivedLine("cid-8", "clear", "cid-9"))
	writeSentTranscript(t, f.transcript("cid-9"), derivedLine("cid-9", "clear", "cid-8", "cid-1"))
	if got := cardIDs(f.s.sentCards(t.Context(), f.session(), 1)); got != "A B" {
		t.Errorf("links in a circle: %q", got)
	}
}

// The history call: older cards only next to older messages.
func TestThreadHistoryHasCardsFromBeforeAClear(t *testing.T) {
	f := newClearFixture(t)
	f.send("toolu_A", "a.txt", "one")
	f.next("cid-2", derivedLine("cid-2", "clear", "cid-1"))
	rows := func() string {
		r := httptest.NewRequest("GET", "/api/rc/history?id=sess-1&limit=50", nil)
		r.Header.Set("Authorization", "Bearer shared-secret")
		w := httptest.NewRecorder()
		f.s.routes().ServeHTTP(w, r)
		var got struct{ Messages []histMsg }
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &got) != nil {
			t.Fatalf("%d %s", w.Code, w.Body.String())
		}
		var out []string
		for _, m := range got.Messages {
			if m.File != nil {
				out = append(out, m.File.ID)
			} else {
				out = append(out, m.Content)
			}
		}
		return strings.Join(out, "|")
	}
	// The first message in sight is newer than the card: the card stays out.
	if got := rows(); got != "fresh start" {
		t.Errorf("rows %q", got)
	}
	// An older message is in sight: the card stands after it.
	old := strings.NewReplacer("08:00:00Z", "07:00:00Z", "fresh start", "earlier").Replace(replyLine)
	f.next("cid-3", derivedLine("cid-3", "clear", "cid-1"), old)
	if got := rows(); got != "earlier|toolu_A|fresh start" {
		t.Errorf("rows %q", got)
	}
}

// A network folder that does not answer: the thread opens, with the cards as the transcript has them.
func TestThreadDoesNotWaitForADeadDisk(t *testing.T) {
	f := newClearFixture(t)
	f.send("toolu_A", "a.txt", "one")
	if err := os.Remove(filepath.Join(f.root, "a.txt")); err != nil {
		t.Fatal(err)
	}
	oldWait, oldLook := sentRefreshWait, sentLook
	sentRefreshWait = 50 * time.Millisecond
	gate := make(chan struct{})
	sentLook = func(cfg docCfg, home string, sf sentFile) (*os.File, os.FileInfo, *docError) {
		<-gate
		return oldLook(cfg, home, sf)
	}
	open := func() (sentFile, time.Duration) {
		at := time.Now()
		cards := f.s.sentCards(t.Context(), f.session(), 0)
		if len(cards) != 1 {
			t.Fatalf("cards: %+v", cards)
		}
		return cards[0].Files[0], time.Since(at)
	}
	for i := range 3 * cap(sentChecks) { // nor do hung checks pile up without end
		sf, d := open()
		if !sf.Openable || d > 500*time.Millisecond {
			t.Fatalf("open %d: %+v after %s", i, sf, d)
		}
	}
	if n := len(sentChecks); n != cap(sentChecks) {
		t.Errorf("%d checks hang, want the limit of %d", n, cap(sentChecks))
	}
	close(gate)
	for range cap(sentChecks) { // all of them have ended when every place is free
		select {
		case sentChecks <- struct{}{}:
		case <-time.After(5 * time.Second):
			t.Fatal("the checks do not end")
		}
	}
	for range cap(sentChecks) {
		<-sentChecks
	}
	sentRefreshWait, sentLook = oldWait, oldLook
	if sf, _ := open(); sf.Openable || sf.Why != sentGone {
		t.Errorf("the disk answers again: %+v", sf)
	}
}
