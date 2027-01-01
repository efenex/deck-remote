package main

import (
	"os"
	"path/filepath"
	"testing"
)

// A row in the transcript says which phone message it is: by the row the receipt names, also when the two
// sides wrote another time into the id of a message that was picked up in the middle of a turn.
func TestMarkSends(t *testing.T) {
	path := filepath.Join(t.TempDir(), phoneLogName)
	p := &phoneLog{path: path}
	land := func(sess, req, send, row string) {
		p.tap(map[string]any{"type": "ask-state", "state": "sent", "requestId": req, "sessionId": sess, "text": "go on"})
		p.tap(map[string]any{"type": "ask-state", "state": "delivered", "requestId": req, "sessionId": sess, "sendId": send, "landedRowId": row})
	}
	land("s1", "r1", "S1", "u1")
	land("s1", "r2", "S2", "queue:2026-01-05T09:19:11.300Z:aaaaaaaaaaaa")
	land("s1", "r3", "S3", "queue:2026-01-05T09:19:15.400Z:aaaaaaaaaaaa") // the same text, four seconds later
	land("s2", "r4", "S4", "u4")
	land("s1", "r5", "S5", "gone")
	p.tap(map[string]any{"type": "ask-state", "state": "queued", "requestId": "r6", "sessionId": "s1", "sendId": "S6"}) // has not landed
	msgs := []histMsg{
		{Role: "user", ID: "u1"},
		{Role: "user", ID: "queue:2026-01-05T09:19:11.100Z:aaaaaaaaaaaa"},
		{Role: "reply", ID: "x"},
		{Role: "user", ID: "queue:2026-01-05T09:19:15.100Z:aaaaaaaaaaaa"},
		{Role: "user", ID: "queue:2026-01-05T09:19:15.100Z:bbbbbbbbbbbb"}, // another text
		{Role: "user", ID: "queue:2026-01-05T09:59:15.100Z:aaaaaaaaaaaa"}, // the same text, typed in the terminal later
		{Role: "user", ID: "u4"}, // another session's receipt
		{Role: "user"},
	}
	want := []string{"S1", "S2", "", "S3", "", "", "", ""}
	check := func(p *phoneLog, when string) {
		t.Helper()
		got := p.markSends("s1", msgs)
		for i := range want {
			if got[i].SendID != want[i] || (want[i] != "") != (got[i].RequestID != "") {
				t.Errorf("%s: row %d: send %q, want %q (request %q)", when, i, got[i].SendID, want[i], got[i].RequestID)
			}
		}
	}
	check(p, "live")
	check(&phoneLog{path: path}, "after a restart")
	if msgs[0].SendID != "" {
		t.Error("markSends changed its input")
	}
	if b, _ := os.ReadFile(path); len(b) == 0 {
		t.Error("nothing was logged")
	}
}
