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

// Files sent before a /clear: the session writes a new transcript, the inbox
// still shows the card.

type clearFixture struct {
	t         *testing.T
	s         *server
	root, dir string
	tok       string
	sw        *sessWatch
}

func newClearFixture(t *testing.T) *clearFixture {
	s, root, _, tp := sentServer(t)
	s.push = &pushManager{notifPath: filepath.Join(s.cfg.homeDir, "notifs.json"), prefs: defaultPushPrefs()}
	f := &clearFixture{t: t, s: s, root: root, dir: filepath.Dir(tp), tok: s.testDocToken(t), sw: &sessWatch{}}
	f.watch()
	return f
}

func (f *clearFixture) session() sessionInfo { return f.s.lists.m["default"].sessions[0] }

func (f *clearFixture) watch() { f.s.watchSentFiles(f.t.Context(), f.session(), f.sw) }

func (f *clearFixture) transcript(id string) string { return filepath.Join(f.dir, id+".jsonl") }

// send has the session send root/name; the watcher then puts its card in the inbox.
func (f *clearFixture) send(card, name, body string) {
	f.t.Helper()
	p := filepath.Join(f.root, name)
	mustWrite(f.t, p, body)
	time.Sleep(10 * time.Millisecond) // a new mtime for the scan cache
	appendFile(f.t, f.transcript(f.session().ClaudeSessionID), sufUse(card, "", p)+sufResult(card, "1 file delivered to user.", att{path: p, size: int64(len(body))}))
	f.watch()
}

func derivedLine(self, via string, from ...string) string {
	var ss []any
	for _, id := range from {
		ss = append(ss, map[string]any{"type": "claude_code_session", "id": id, "via": via})
	}
	b, _ := json.Marshal(map[string]any{"type": "derived-from", "v": 1, "sessionId": self, "sessions": ss})
	return string(b) + "\n"
}

const replyLine = `{"type":"assistant","timestamp":"2026-12-11T08:00:00Z","message":{"role":"assistant","content":[{"type":"text","text":"fresh start"}]}}` + "\n"

// next moves the session to a new transcript that begins with lines.
func (f *clearFixture) next(id string, lines ...string) {
	f.t.Helper()
	writeSentTranscript(f.t, f.transcript(id), append(lines, replyLine)...)
	se := f.session()
	se.ClaudeSessionID = id
	f.s.lists.m["default"] = listCacheEntry{sessions: []sessionInfo{se}, at: time.Now().Add(time.Hour)}
	f.s.replies = newReplyCache()
	f.watch()
}

func (f *clearFixture) inbox() []notification {
	f.t.Helper()
	r := httptest.NewRequest("GET", "/api/rc/notifications?limit=200", nil)
	r.Header.Set("Authorization", "Bearer "+f.tok)
	r.RemoteAddr = "127.0.0.1:1234"
	w := httptest.NewRecorder()
	f.s.routes().ServeHTTP(w, r)
	var got struct{ Notifications []notification }
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &got) != nil {
		f.t.Fatalf("inbox: %d %s", w.Code, w.Body.String())
	}
	return got.Notifications
}

// file is the first file of card as the inbox shows it now.
func (f *clearFixture) file(card string) sentFile {
	f.t.Helper()
	for _, n := range f.inbox() {
		if n.File != nil && n.File.ID == card {
			return n.File.Files[0]
		}
	}
	f.t.Fatalf("card %s is not in the inbox", card)
	return sentFile{}
}

func (f *clearFixture) wantDownload(card, body string) {
	f.t.Helper()
	if sf := f.file(card); !sf.Openable || sf.Why != "" {
		f.t.Errorf("%s: the inbox offers no button: %+v", card, sf)
	}
	w := sentOpen(f.t, f.s, f.tok, card, 0)
	var res struct{ URL string }
	_ = json.Unmarshal(w.Body.Bytes(), &res)
	if w.Code != 200 {
		f.t.Fatalf("open %s: %d %s", card, w.Code, w.Body.String())
	}
	if g := sentRaw(f.s, res.URL); g.Code != 200 || g.Body.String() != body {
		f.t.Fatalf("raw %s: %d %s", card, g.Code, g.Body.String())
	}
}

func (f *clearFixture) wantRefused(card string, code int, why string) {
	f.t.Helper()
	if w := sentOpen(f.t, f.s, f.tok, card, 0); w.Code != code || !strings.Contains(w.Body.String(), why) {
		f.t.Errorf("open %s: %d %s, want %d %q", card, w.Code, w.Body.String(), code, why)
	}
}

// legacy drops what an entry from before this change does not have.
func (f *clearFixture) legacy() {
	for i := range f.s.push.notifs {
		f.s.push.notifs[i].TranscriptID = ""
	}
}

func TestSentAfterClear(t *testing.T) {
	for _, legacy := range []bool{false, true} {
		f := newClearFixture(t)
		f.send("toolu_A", "a.txt", "one")
		f.wantDownload("toolu_A", "one") // the current transcript, as before
		if legacy {
			f.legacy()
		}
		f.next("cid-2", derivedLine("cid-2", "clear", "cid-1"))
		f.wantDownload("toolu_A", "one")
		f.send("toolu_B", "b.txt", "two")
		// Two clears in a row: Claude Code names the empty conversation first, then the real one.
		writeSentTranscript(t, f.transcript("cid-3"), derivedLine("cid-3", "clear", "cid-2"))
		f.next("cid-4", derivedLine("cid-4", "clear", "cid-3", "cid-2"))
		f.wantDownload("toolu_A", "one")
		f.wantDownload("toolu_B", "two")
		f.next("cid-5", derivedLine("cid-5", "clear", "cid-4"))
		f.wantDownload("toolu_A", "one")
	}
}

// The entry names its transcript, so a conversation that started anew without a /clear loses nothing.
func TestSentAfterNewConversationWithoutLink(t *testing.T) {
	f := newClearFixture(t)
	f.send("toolu_A", "a.txt", "one")
	f.next("cid-2")
	f.wantDownload("toolu_A", "one")
	f.legacy() // an older entry has only the links, and here there are none
	f.wantRefused("toolu_A", 404, "no such SendUserFile")
	if sf := f.file("toolu_A"); sf.Openable || sf.Why != sentNoTranscript {
		t.Errorf("card: %+v", sf)
	}
}

func TestSentAfterClearRefusals(t *testing.T) {
	f := newClearFixture(t)
	secret := filepath.Join(f.root, "other.txt")
	mustWrite(t, secret, "not yours")
	// Another session's transcript in the same folder: its card is real, but not of this session.
	other := func(id, card string) {
		writeSentTranscript(t, f.transcript(id), sufUse(card, "", secret), sufResult(card, "", att{path: secret, size: 9}))
	}
	other("foreign", "toolu_X")
	for _, via := range []string{"fork", "resume", "subprocess", "compact", ""} {
		f.next("cid-"+via+"2", derivedLine("cid-"+via+"2", via, "foreign"))
		f.wantRefused("toolu_X", 404, "no such SendUserFile")
	}
	// Even a /clear link does not serve a card that this session's inbox does not have.
	f.next("cid-3", derivedLine("cid-3", "clear", "foreign"))
	f.wantRefused("toolu_X", 404, "no such SendUserFile")
	// Nor does an entry of another session.
	add := func(n notification) {
		n.Kind = "file"
		f.s.push.notifs = append(f.s.push.notifs, n)
	}
	card := func(id string) *sentCard {
		return &sentCard{ID: id, Files: []sentFile{{Name: "other.txt", Path: secret, Size: 9, Openable: true}}}
	}
	add(notification{ID: "n1", SessionID: "sess-2", TranscriptID: "foreign", File: card("toolu_X")})
	f.wantRefused("toolu_X", 404, "no such SendUserFile")
	if sf := f.file("toolu_X"); sf.Openable || sf.Why != sentNoSession {
		t.Errorf("card of an unlisted session: %+v", sf)
	}
	// An entry alone is no proof either: the transcript has to hold the call.
	add(notification{ID: "n2", SessionID: "sess-1", TranscriptID: "foreign", File: card("toolu_never")})
	other("elsewhere", "toolu_path") // a real call, but the entry reaches it by a path instead of an id
	add(notification{ID: "n3", SessionID: "sess-1", TranscriptID: "../" + filepath.Base(f.dir) + "/elsewhere", File: card("toolu_path")})
	for _, id := range []string{"toolu_never", "toolu_path"} {
		f.wantRefused(id, 404, "no such SendUserFile")
		if f.file(id).Openable {
			t.Errorf("%s: the inbox offers a button", id)
		}
	}
	// An entry without a transcript leads back over a /clear only, not over a fork or the like.
	other("forked", "toolu_F")
	add(notification{ID: "n5", SessionID: "sess-1", File: card("toolu_F")})
	for _, via := range []string{"fork", "resume", "subprocess", "compact", ""} {
		f.next("cid-"+via+"4", derivedLine("cid-"+via+"4", via, "forked"))
		f.wantRefused("toolu_F", 404, "no such SendUserFile")
	}
	// A path that Claude Code did not validate stays refused behind a /clear.
	writeSentTranscript(t, f.transcript("early"), sufUse("toolu_V", "", secret), sufResult("toolu_V", "", att{path: secret, size: 9, invalid: true}))
	add(notification{ID: "n4", SessionID: "sess-1", TranscriptID: "early", File: card("toolu_V")})
	f.wantRefused("toolu_V", 403, "did not validate")
	if f.file("toolu_V").Openable {
		t.Error("toolu_V: the inbox offers a button")
	}
	// The phone can name neither a path nor a transcript.
	r := httptest.NewRequest("POST", "/api/rc/sentfile/open", strings.NewReader(`{"session":"sess-1","card":"toolu_X","index":0,"path":"`+secret+`","transcript":"foreign","transcriptId":"foreign"}`))
	r.Header.Set("Authorization", "Bearer "+f.tok)
	w := httptest.NewRecorder()
	f.s.routes().ServeHTTP(w, r)
	if w.Code != 404 {
		t.Errorf("path and transcript from the phone: %d %s", w.Code, w.Body.String())
	}
}

// Links in a circle, to itself or in another line's text end the search or are not links.
func TestSentClearLinksThatLeadNowhere(t *testing.T) {
	f := newClearFixture(t)
	f.send("toolu_A", "a.txt", "one")
	f.legacy()
	f.next("cid-2", derivedLine("cid-2", "clear", "cid-2", "cid-3"))
	writeSentTranscript(t, f.transcript("cid-3"), derivedLine("cid-3", "clear", "cid-2"))
	f.wantRefused("toolu_A", 404, "no such SendUserFile")
	quoted, _ := json.Marshal(derivedLine("cid-4", "clear", "cid-1"))
	f.next("cid-4", `{"type":"user","message":{"role":"user","content":`+string(quoted)+"}}\n", derivedLine("cid-9", "clear", "cid-1"))
	f.wantRefused("toolu_A", 404, "no such SendUserFile")
}

func TestSentGoneOrChangedSaysSo(t *testing.T) {
	f := newClearFixture(t)
	f.send("toolu_A", "a.txt", "one")
	f.send("toolu_B", "b.txt", "two")
	f.next("cid-2", derivedLine("cid-2", "clear", "cid-1"))
	if err := os.Remove(filepath.Join(f.root, "a.txt")); err != nil {
		t.Fatal(err)
	}
	mustWrite(t, filepath.Join(f.root, "b.txt"), "longer")
	f.wantRefused("toolu_A", 404, "moved or deleted")
	f.wantRefused("toolu_B", 409, "changed on disk")
	for card, why := range map[string]string{"toolu_A": sentGone, "toolu_B": "the file changed on disk since it was sent"} {
		if sf := f.file(card); sf.Openable || sf.Why != why || !sf.Delivered {
			t.Errorf("%s: %+v", card, sf)
		}
	}
	// It is what the disk says now, not a verdict that stays.
	mustWrite(t, filepath.Join(f.root, "a.txt"), "one")
	f.wantDownload("toolu_A", "one")
	// The thread's cards say it too.
	f.send("toolu_C", "c.txt", "three")
	if err := os.Remove(filepath.Join(f.root, "c.txt")); err != nil {
		t.Fatal(err)
	}
	if cards := f.s.sentCards(t.Context(), f.session(), 0); len(cards) != 1 || cards[0].Files[0].Openable || cards[0].Files[0].Why != sentGone {
		t.Errorf("thread: %+v", cards)
	}
}

// A session list that takes long does not hold the inbox up; the cards are then as they were stored.
func TestSentInboxDoesNotWaitForSlowList(t *testing.T) {
	f := newClearFixture(t)
	f.send("toolu_A", "a.txt", "one")
	if err := os.Remove(filepath.Join(f.root, "a.txt")); err != nil {
		t.Fatal(err)
	}
	old := sentRefreshWait
	sentRefreshWait = 50 * time.Millisecond
	defer func() { sentRefreshWait = old }()
	f.s.cfg.bin = filepath.Join(t.TempDir(), "agent-deck")
	if err := os.WriteFile(f.s.cfg.bin, []byte("#!/bin/sh\nsleep 1\necho '[]'\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	good := f.s.lists.m["default"]
	f.s.lists.m = map[string]listCacheEntry{}
	at := time.Now()
	if sf := f.file("toolu_A"); !sf.Openable {
		t.Errorf("not the stored card: %+v", sf)
	}
	if d := time.Since(at); d > 800*time.Millisecond {
		t.Errorf("the inbox took %s", d)
	}
	f.s.sentRefresh.Lock() // the check that went on is over
	f.s.sentRefresh.Unlock()
	f.s.lists.mu.Lock()
	f.s.lists.m["default"] = good
	f.s.lists.mu.Unlock()
	sentRefreshWait = old
	if sf := f.file("toolu_A"); sf.Openable || sf.Why != sentGone {
		t.Errorf("the next read: %+v", sf)
	}
}
