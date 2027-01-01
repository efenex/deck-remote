package main

import (
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
)

func pasted(id, text string) string {
	return `<pasted_content id="` + id + `">` + "\n" + text + "\n" + `</pasted_content id="` + id + `">`
}

func TestStripPasted(t *testing.T) {
	fence := "```"
	for name, c := range map[string]struct{ in, want string }{
		"whole message":       {pasted("0a1b", "one\ntwo"), "one\ntwo"},
		"between typed lines": {"look:\n\n" + pasted("0a1b", "one") + "\n\nand then", "look:\n\none\n\nand then"},
		"two pastes":          {pasted("0a1b", "one") + "\nvs\n" + pasted("2c3d", "two"), "one\nvs\ntwo"},
		"blank lines kept":    {pasted("0a1b", "\n  one\n"), "\n  one\n"},
		"empty paste":         {"a\n<pasted_content id=\"0a1b\">\n</pasted_content id=\"0a1b\">\nb", "a\nb"},
		"windows lines":       {"<pasted_content id=\"0a1b\">\r\none\r\n</pasted_content id=\"0a1b\">\r\nb", "one\r\nb"},
		"code in the paste":   {pasted("0a1b", fence+"\ncode") + "\ntyped", fence + "\ncode\ntyped"},
		"after a code block":  {fence + "go\nx\n" + fence + "\n" + pasted("0a1b", "one"), fence + "go\nx\n" + fence + "\none"},
		"inline code first":   {fence + "x" + fence + "\n" + pasted("0a1b", "one"), fence + "x" + fence + "\none"},
		"tag inside a paste":  {pasted("0a1b", pasted("2c3d", "one")), pasted("2c3d", "one")},
	} {
		if got := stripPasted(c.in); got != c.want {
			t.Errorf("%s: %q, want %q", name, got, c.want)
		}
	}
	for name, in := range map[string]string{
		"in a sentence":           `why does it show </pasted_content id="0a1b"> and <pasted_content id="0a1b"> at all?`,
		"pair in one line":        `<pasted_content id="0a1b"> x </pasted_content id="0a1b">`,
		"in a code block":         fence + "\n" + pasted("0a1b", "one") + "\n" + fence,
		"in a tilde code block":   "~~~~ text\n~~~\n" + pasted("0a1b", "one") + "\n~~~~",
		"in an open code block":   fence + "\n" + pasted("0a1b", "one"),
		"indented code":           "    <pasted_content id=\"0a1b\">\n    one\n    </pasted_content id=\"0a1b\">",
		"opening tag alone":       "<pasted_content id=\"0a1b\">\none",
		"closing tag alone":       "one\n</pasted_content id=\"0a1b\">",
		"closing tag comes first": "</pasted_content id=\"0a1b\">\none\n<pasted_content id=\"0a1b\">",
		"another id":              "<pasted_content id=\"0a1b\">\none\n</pasted_content id=\"2c3d\">",
		"no id":                   "<pasted_content>\none\n</pasted_content>",
	} {
		if got := stripPasted(in); got != in {
			t.Errorf("%s: %q became %q", name, in, got)
		}
	}
}

// Every way a message of the operator or of another session reaches the thread,
// through the history handler.
func TestHistoryShowsPastedTextWithoutTags(t *testing.T) {
	user := func(id, text string) string {
		b, _ := json.Marshal(map[string]any{"type": "user", "uuid": id, "timestamp": "2026-12-11T08:00:00Z", "message": map[string]any{"role": "user", "content": text}})
		return string(b) + "\n"
	}
	withImage, _ := json.Marshal(map[string]any{"type": "user", "uuid": "u3", "timestamp": "2026-12-11T08:00:00Z", "message": map[string]any{"role": "user", "content": []any{
		map[string]any{"type": "text", "text": pasted("0a1b", "with a picture")}, map[string]any{"type": "image", "source": map[string]any{}}}}})
	queued := func(origin, text string) string {
		b, _ := json.Marshal(map[string]any{"type": "attachment", "timestamp": "2026-12-11T08:00:01Z", "attachment": map[string]any{
			"type": "queued_command", "commandMode": "prompt", "prompt": text, "timestamp": "2026-12-11T08:00:01Z", "origin": map[string]any{"kind": origin}}})
		return string(b) + "\n"
	}
	code := "see\n```\n" + pasted("0a1b", "x") + "\n```"
	peer := "\n\n" + pasted("0a1b", "[agent-deck from:abc-1]\nthe build is done") + "\n"
	s, _, _, _ := sentServer(t,
		user("u1", "\n\n"+pasted("0a1b", "a long text\n\nin two parts")+"\n"),
		user("u2", "compare\n\n"+pasted("0a1b", "this")+"\n\nand answer"),
		string(withImage)+"\n",
		user("u4", code),
		queued("human", pasted("0a1b", "typed while busy")),
		queued("peer", pasted("0a1b", "[agent-deck from:abc-1]\nqueued news")),
		user("u5", peer),
		user("u6", pasted("0a1b", "<system-reminder is a word I pasted")),
	)
	r := httptest.NewRequest("GET", "/api/rc/history?id=sess-1&limit=50", nil)
	r.Header.Set("Authorization", "Bearer shared-secret")
	w := httptest.NewRecorder()
	s.routes().ServeHTTP(w, r)
	var got struct{ Messages []histMsg }
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &got) != nil {
		t.Fatalf("history: %d %s", w.Code, w.Body.String())
	}
	var rows []string
	for _, m := range got.Messages {
		if m.Role != "reply" {
			rows = append(rows, m.Role+"|"+m.Origin+"|"+m.Content)
		}
	}
	want := []string{
		"user|human|a long text\n\nin two parts",
		"user|human|compare\n\nthis\n\nand answer",
		"user|human|with a picture",
		"user|human|" + code,
		"user|human|typed while busy",
		"peer|peer:abc-1|queued news",
		"peer|peer:abc-1|the build is done",
		"user|human|<system-reminder is a word I pasted",
	}
	if strings.Join(rows, "\x00") != strings.Join(want, "\x00") {
		t.Errorf("rows:\n%q\nwant:\n%q", rows, want)
	}
}

func TestRecallShowsPastedTextWithoutTags(t *testing.T) {
	msgs := recallMessages([]recallRow{
		{ID: "a", Kind: "user", TS: "2026-12-11T08:00:00Z", Body: "\n\n" + pasted("0a1b", "one") + "\n", Origin: "human"},
		{ID: "b", Kind: "user", TS: "2026-12-11T08:00:01Z", Body: pasted("0a1b", "[agent-deck from:abc-1]\ntwo")},
		{ID: "c", Kind: "user", TS: "2026-12-11T08:00:02Z", Body: pasted("0a1b", "three"), Origin: "peer:abc-1"},
		{ID: "d", Kind: "system", RawType: "attachment/queued_command", TS: "2026-12-11T08:00:03Z", Body: pasted("0a1b", "four")},
	})
	want := []string{"user|one", "peer|two", "peer|three", "user|four"}
	if len(msgs) != len(want) {
		t.Fatalf("rows: %+v", msgs)
	}
	for i, m := range msgs {
		if m.Role+"|"+m.Content != want[i] {
			t.Errorf("row %d: %s|%s, want %s", i, m.Role, m.Content, want[i])
		}
	}
	// The id of a queued row is made from the prompt as it was sent, so it still joins the other copy.
	if msgs[3].ID != queuedID("2026-12-11T08:00:03Z", pasted("0a1b", "four")) {
		t.Errorf("queued id: %s", msgs[3].ID)
	}
}
