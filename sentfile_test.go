package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// ---- transcript fixtures (shapes copied from real Claude Code 2.1.x transcripts) ----

func sufUse(id, caption string, files ...string) string {
	in := map[string]any{"files": files, "status": "normal", "display": "attach"}
	if caption != "" {
		in["caption"] = caption
	}
	b, _ := json.Marshal(map[string]any{
		"type": "assistant", "uuid": "u-" + id, "timestamp": "2026-12-11T07:51:45.484Z",
		"message": map[string]any{"role": "assistant", "content": []any{
			map[string]any{"type": "tool_use", "id": id, "name": "SendUserFile", "input": in},
		}},
	})
	return string(b) + "\n"
}

type att struct {
	path    string
	size    int64
	uuid    string
	errMsg  string
	sha     string
	invalid bool
}

func sufResult(id, text string, atts ...att) string {
	var as []any
	for _, a := range atts {
		m := map[string]any{"path": a.path, "size": a.size, "isImage": false, "media_type": "text/html", "pathValidated": !a.invalid}
		if a.uuid != "" {
			m["file_uuid"] = a.uuid
		}
		if a.errMsg != "" {
			m["upload_error"], m["upload_error_code"] = a.errMsg, "file_too_large"
		}
		if a.sha != "" {
			m["content_sha256"] = a.sha
		}
		as = append(as, m)
	}
	b, _ := json.Marshal(map[string]any{
		"type": "user", "uuid": "r-" + id, "timestamp": "2026-12-11T07:52:09.956Z",
		"message":       map[string]any{"role": "user", "content": []any{map[string]any{"tool_use_id": id, "type": "tool_result", "content": text}}},
		"toolUseResult": map[string]any{"display": "attach", "attachments": as},
	})
	return string(b) + "\n"
}

func writeSentTranscript(t *testing.T, path string, lines ...string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(strings.Join(lines, "")), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestSentScanDeliveredNotDeliveredMultiCaptionless(t *testing.T) {
	p := filepath.Join(t.TempDir(), "t.jsonl")
	writeSentTranscript(t, p,
		sufUse("toolu_A", "big sheet", "/tmp/s/sheet.html"),
		sufResult("toolu_A", "1 file could NOT be delivered to the user:\n  /tmp/s/sheet.html (31.0 MiB): 31.0 MiB exceeds the 30 MiB upload limit",
			att{path: "/tmp/s/sheet.html", size: 32467575, errMsg: "31.0 MiB exceeds the 30 MiB upload limit"}),
		sufUse("toolu_B", "", "/r/a.png", "/r/b.pdf"),
		sufResult("toolu_B", "2 files delivered to user.",
			att{path: "/r/a.png", size: 10, uuid: "u1"}, att{path: "/r/b.pdf", size: 20, uuid: "u2", sha: "ab"}),
	)
	cards, err := scanSentFiles(p)
	if err != nil || len(cards) != 2 {
		t.Fatalf("cards=%+v err=%v", cards, err)
	}
	a := cards[0]
	if a.ID != "toolu_A" || a.Caption != "big sheet" || len(a.Files) != 1 || a.Files[0].Delivered ||
		a.Files[0].Reason != "31.0 MiB exceeds the 30 MiB upload limit" || a.Files[0].Size != 32467575 || a.Ts == 0 {
		t.Fatalf("not-delivered card: %+v", a)
	}
	b := cards[1]
	if b.Caption != "" || len(b.Files) != 2 || !b.Files[0].Delivered || !b.Files[1].Delivered || b.Files[1].sha != "ab" || b.Files[0].Name != "a.png" {
		t.Fatalf("multi card: %+v", b)
	}
}

func TestSentScanAttachmentDeliveryStatus(t *testing.T) {
	const path = "/Users/example/report.md"
	for _, tc := range []struct {
		name, text, attachmentFields, reason string
	}{
		{name: "without_uuid", text: "1 file delivered to user."},
		{name: "failure_text", text: "1 file could NOT be delivered to the user: upload unavailable", attachmentFields: `,"file_uuid":"u1"`, reason: "1 file could NOT be delivered to the user: upload unavailable"},
		{name: "error_message", text: "1 file delivered to user.", attachmentFields: `,"upload_error":"upload unavailable"`, reason: "upload unavailable"},
		{name: "error_code", text: "1 file delivered to user.", attachmentFields: `,"upload_error_code":"upload_failed"`, reason: "upload_failed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			transcript := filepath.Join(t.TempDir(), "t.jsonl")
			text, _ := json.Marshal(tc.text)
			writeSentTranscript(t, transcript, sufUse("toolu_report", "Report", path),
				`{"type":"user","timestamp":"2026-12-11T17:53:17Z","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_report","content":`+string(text)+`}]},`+
					`"toolUseResult":{"caption":"Report","display":"attach","attachments":[{"path":"`+path+`","size":22661,"isImage":false,"media_type":"text/markdown","pathValidated":true`+tc.attachmentFields+`}]}}`+"\n")
			cards, err := scanSentFiles(transcript)
			if err != nil || len(cards) != 1 || len(cards[0].Files) != 1 {
				t.Fatalf("cards=%+v err=%v", cards, err)
			}
			f := cards[0].Files[0]
			if f.Delivered != (tc.reason == "") || f.Reason != tc.reason || !f.validated || f.Size != 22661 {
				t.Fatalf("attachment=%+v, want delivered=%v reason=%q", f, tc.reason == "", tc.reason)
			}
		})
	}
}

// sufMapResult is a SendUserFile result line with the given text and attachments.
func sufMapResult(id, text string, isError bool, atts ...map[string]any) string {
	block := map[string]any{"type": "tool_result", "tool_use_id": id, "content": text}
	if isError {
		block["is_error"] = true
	}
	b, _ := json.Marshal(map[string]any{
		"type": "user", "timestamp": "2026-12-11T17:53:17Z",
		"message":       map[string]any{"role": "user", "content": []any{block}},
		"toolUseResult": map[string]any{"display": "attach", "attachments": atts},
	})
	return string(b) + "\n"
}

// A send that partly fails: the result text names the failure, but each
// attachment carries its own outcome, so the delivered one stays delivered.
func TestSentScanMixedResultPerAttachment(t *testing.T) {
	const text = "1 file delivered to user.\n  /r/a.png → file_uuid: u1\n1 file could NOT be delivered to the user:\n  /r/big.html: too big"
	for _, tc := range []struct {
		name    string
		isError bool
		big     map[string]any
		want    [2]string // reasons of a.png, big.html ("" = delivered)
	}{
		{name: "upload_error", big: map[string]any{"upload_error": "too big"}, want: [2]string{"", "too big"}},
		{name: "upload_error_code", big: map[string]any{"upload_error_code": "file_too_large"}, want: [2]string{"", "file_too_large"}},
		{name: "partial_error", big: map[string]any{"partial_error": "not uploaded to Remote Control viewers"},
			want: [2]string{"", "partly delivered: not uploaded to Remote Control viewers"}},
		// is_error is the whole call failing: it still reaches every file.
		{name: "is_error", isError: true, big: map[string]any{"upload_error": "too big"}, want: [2]string{"1 file could NOT be delivered to the user:", "too big"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := filepath.Join(t.TempDir(), "t.jsonl")
			big := map[string]any{"path": "/r/big.html", "size": 9, "pathValidated": true}
			for k, v := range tc.big {
				big[k] = v
			}
			writeSentTranscript(t, p, sufUse("toolu_M", "", "/r/a.png", "/r/big.html"),
				sufMapResult("toolu_M", text, tc.isError, map[string]any{"path": "/r/a.png", "size": 5, "pathValidated": true, "file_uuid": "u1"}, big))
			cards, err := scanSentFiles(p)
			if err != nil || len(cards) != 1 || len(cards[0].Files) != 2 {
				t.Fatalf("cards=%+v err=%v", cards, err)
			}
			if tc.isError && cards[0].Error != tc.want[0] {
				t.Errorf("card error = %q, want %q", cards[0].Error, tc.want[0])
			}
			for i, f := range cards[0].Files {
				if f.Delivered != (tc.want[i] == "") || f.Reason != tc.want[i] {
					t.Fatalf("file %d = %+v, want reason %q", i, f, tc.want[i])
				}
			}
		})
	}
}

// A file missing from a result whose attachments carry their own outcomes is
// "not in the tool result", not the first line of the result text.
func TestSentScanMixedResultMissingFile(t *testing.T) {
	p := filepath.Join(t.TempDir(), "t.jsonl")
	writeSentTranscript(t, p, sufUse("toolu_N", "", "/r/a.png", "/r/big.html", "/r/c.txt"),
		sufMapResult("toolu_N", "1 file delivered to user.\n1 file could NOT be delivered to the user:\n  /r/big.html: too big", false,
			map[string]any{"path": "/r/a.png", "size": 5, "pathValidated": true, "file_uuid": "u1"},
			map[string]any{"path": "/r/big.html", "size": 9, "pathValidated": true, "upload_error": "too big"}))
	cards, err := scanSentFiles(p)
	if err != nil || len(cards) != 1 || len(cards[0].Files) != 3 {
		t.Fatalf("cards=%+v err=%v", cards, err)
	}
	for i, want := range []string{"", "too big", "not in the tool result"} {
		if f := cards[0].Files[i]; f.Delivered != (want == "") || f.Reason != want {
			t.Fatalf("file %d = %+v, want reason %q", i, f, want)
		}
	}
}

// In a partly failed send, a file listed under "could NOT be delivered" is not
// delivered even when its attachment has no error of its own; the reason is
// the text after its path on that line.
func TestSentScanMixedResultListedFailure(t *testing.T) {
	const two = "2 files could NOT be delivered to the user:"
	const one = "1 file could NOT be delivered to the user:"
	type file struct{ path, own, want string } // want "" = delivered
	for _, tc := range []struct {
		name, text string
		files      []file
	}{
		// The same failure can appear on the attachment and in the list.
		// Neither repetition nor a pathless line accounts for the second file.
		{name: "unlisted",
			text:  two + "\n  /r/big.html: too big\n  1 more not uploaded: quota",
			files: []file{{"/r/big.html", "too big", "too big"}, {"/r/q.md", "", two}}},
		{name: "repeated_path",
			text:  "3 files could not be delivered\n  /r/q.md: quota\n  /r/q.md: quota",
			files: []file{{"/r/a.png", "", "3 files could not be delivered"}, {"/r/big.html", "too big", "too big"}, {"/r/q.md", "", "quota"}}},
		{name: "own_and_separate_listed",
			text:  two + "\n  /r/q.md: quota",
			files: []file{{"/r/a.png", "", ""}, {"/r/big.html", "too big", "too big"}, {"/r/q.md", "", "quota"}}},
		{name: "success_in_failure_block",
			text:  two + "\n  /r/big.html (31.0 MiB): too big\n  /r/q.md → file_uuid: 1",
			files: []file{{"/r/a.png", "", two}, {"/r/big.html", "too big", "too big"}, {"/r/q.md", "", two}}},
		{name: "basename_boundaries",
			text:  two + "\n  /r/big.html (31.0 MiB): too big\n  /r/q.mdx (31,0 MiB): quota",
			files: []file{{"/r/x", "", ""}, {"/r/q.md", "", ""}, {"/r/big.html", "too big", "too big"}, {"/r/q.mdx", "", "quota"}}},
		{name: "crlf_bare_path",
			text:  two + "\r\n  /r/big.html: too big\r\n  /r/q.md\r\n",
			files: []file{{"/r/a.png", "", ""}, {"/r/big.html", "too big", "too big"}, {"/r/q.md", "", "/r/q.md"}}},
		{name: "short_path_failed",
			text:  one + "\n  /r/x: quota",
			files: []file{{"/r/x", "quota", "quota"}, {"/r/x (1).md", "", ""}}},
		// Previously the shorter path inherited its sibling's reason. It must
		// remain failed, but cannot account for another failure in the count.
		{name: "long_path_failed",
			text:  two + "\n  /r/x (1).md: quota",
			files: []file{{"/r/x", "", two}, {"/r/x (1).md", "quota", "quota"}, {"/r/a.png", "", two}}},
		{name: "long_path_fully_accounted",
			text:  one + "\n  /r/x (1).md: quota",
			files: []file{{"/r/x", "", one}, {"/r/x (1).md", "quota", "quota"}, {"/r/a.png", "", ""}}},
		{name: "no_own_errors",
			text:  "1 file delivered to user.\n  /r/a.png\n" + one + "\n  /r/q.md: quota",
			files: []file{{"/r/a.png", "", one}, {"/r/q.md", "", "quota"}}},
		{name: "witness",
			text:  "1 file delivered to user.\n  /r/a.png\n2 files could NOT be delivered to the user:\n  /r/big.html: too big\n  /r/q.md: quota",
			files: []file{{"/r/a.png", "", ""}, {"/r/big.html", "too big", "too big"}, {"/r/q.md", "", "quota"}}},
		// /r/q.md is a prefix of the listed /r/q.mdx and is not the same file.
		{name: "path_prefix",
			text:  "2 files delivered to user.\n  /r/a.png\n  /r/q.md\n2 files could NOT be delivered to the user:\n  /r/big.html: too big\n  /r/q.mdx: quota",
			files: []file{{"/r/a.png", "", ""}, {"/r/big.html", "too big", "too big"}, {"/r/q.md", "", ""}, {"/r/q.mdx", "", "quota"}}},
		// The real line shape: size in parentheses, then a trailer line.
		{name: "size_and_trailer",
			text:  "2 files could NOT be delivered to the user:\n  /r/big.html (31.0 MiB): too big\n  /r/x.html (31.0 MiB): 31.0 MiB exceeds the 30 MiB upload limit\nTell the user the file was not delivered and why.",
			files: []file{{"/r/big.html", "too big", "too big"}, {"/r/x.html", "", "31.0 MiB exceeds the 30 MiB upload limit"}}},
		// A line with only the path: the reason is the path.
		{name: "bare_path",
			text:  "2 files could NOT be delivered to the user:\n  /r/big.html: too big\n  /r/q.md",
			files: []file{{"/r/big.html", "too big", "too big"}, {"/r/q.md", "", "/r/q.md"}}},
		{name: "colon_in_path",
			text:  "2 files could NOT be delivered to the user:\n  /r/big.html: too big\n  /r/c:d.md: quota",
			files: []file{{"/r/big.html", "too big", "too big"}, {"/r/c:d.md", "", "quota"}}},
		// Only the indented block under the header counts: a file listed in a
		// later delivered block stays delivered.
		{name: "failed_block_first",
			text:  "2 files could NOT be delivered to the user:\n  /r/big.html: too big\n  /r/q.md: quota\n1 file delivered to user.\n  /r/a.png",
			files: []file{{"/r/big.html", "too big", "too big"}, {"/r/q.md", "", "quota"}, {"/r/a.png", "", ""}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := filepath.Join(t.TempDir(), "t.jsonl")
			var paths []string
			var atts []map[string]any
			for _, f := range tc.files {
				paths = append(paths, f.path)
				a := map[string]any{"path": f.path, "size": 5, "pathValidated": true}
				if f.own != "" {
					a["upload_error"] = f.own
				}
				atts = append(atts, a)
			}
			writeSentTranscript(t, p, sufUse("toolu_L", "", paths...), sufMapResult("toolu_L", tc.text, false, atts...))
			cards, err := scanSentFiles(p)
			if err != nil || len(cards) != 1 || len(cards[0].Files) != len(tc.files) {
				t.Fatalf("cards=%+v err=%v", cards, err)
			}
			for i, want := range tc.files {
				if f := cards[0].Files[i]; f.Delivered != (want.want == "") || f.Reason != want.want {
					t.Errorf("file %d = %+v, want reason %q", i, f, want.want)
				}
			}
		})
	}
}

func sentScanResult(t *testing.T, paths []string, result string) sentCard {
	t.Helper()
	st := sentScan{uses: map[string]sentUse{}}
	st.line([]byte(sufUse("send", "", paths...)))
	st.line([]byte(result))
	if len(st.cards) != 1 || len(st.cards[0].Files) != len(paths) {
		t.Fatalf("cards = %+v", st.cards)
	}
	return st.cards[0]
}

func TestSentScanUnfamiliarSize(t *testing.T) {
	const prefix = "2 files could NOT be delivered\n  /r/big.html (31.0 MiB): too big\n  /r/q.md"
	for _, suffix := range []string{" (31,0 MiB): quota", " (31.0MiB): quota", " (1,024 bytes): quota", " [31.0 MiB]: quota", " (31.0 MiB) - quota"} {
		t.Run(suffix, func(t *testing.T) {
			card := sentScanResult(t, []string{"/r/a.png", "/r/big.html", "/r/q.md"},
				sufResult("send", prefix+suffix, att{path: "/r/a.png"}, att{path: "/r/big.html", errMsg: "too big"}, att{path: "/r/q.md"}))
			a, big, q := card.Files[0], card.Files[1], card.Files[2]
			if !a.Delivered || big.Delivered || big.Reason != "too big" || q.Delivered || !strings.Contains(q.Reason, "quota") {
				t.Fatalf("only the unlisted sibling should succeed: %+v", card.Files)
			}
		})
	}
}

// A relaxed suffix can only clear the veto for an unlisted, clean sibling.
func TestSentScanUnfamiliarSizeVeto(t *testing.T) {
	const header = "2 files could NOT be delivered"
	const list = "\n  /r/q.md (31,0 MiB): quota"
	for _, tc := range []struct {
		name, input, path, other string
	}{
		{"raw_relative", "sub/b.md", "/r/sub/b.md", "\n  sub/b.md\r"},
		{"undercount", "/r/a.png", "/r/a.png", "\n  ~/a.png: also"},
		{"deeper", "./a.md", "/r/a.md", "\n    /r/a.md: deeper"},
		{"empty", "", "", ""},
		{"duplicate_error", "/r/big.html", "/r/big.html", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			st := sentScan{uses: map[string]sentUse{"send": {cwd: "/r", files: []string{tc.input, "/r/big.html", "/r/q.md"}}}}
			st.line([]byte(sufResult("send", header+tc.other+list, att{path: tc.path}, att{path: "/r/big.html", errMsg: "too big"}, att{path: "/r/q.md"})))
			for _, f := range st.cards[0].Files {
				if f.Delivered {
					t.Errorf("unexpected delivery: %+v", f)
				}
			}
		})
	}
	// Without cwd the relative spelling could be the listed absolute one,
	// even when the latter has no attachment of its own.
	card := sentScanResult(t, []string{"q.md", "/r/q.md", "/r/big.html"},
		sufResult("send", header+list, att{path: "q.md"}, att{path: "/r/big.html", errMsg: "too big"}))
	if card.Files[0].Delivered {
		t.Fatalf("possible alias of listed file: %+v", card.Files)
	}
	const one = "1 file could NOT be delivered"
	card = sentScanResult(t, []string{"/r/a.png", "/r/q.md", "/r/big.html"},
		sufResult("send", "  "+one+"\n  /r/a.png: quota\n"+one+list,
			att{path: "/r/a.png"}, att{path: "/r/q.md"}, att{path: "/r/big.html", errMsg: "too big"}))
	if card.Files[0].Delivered {
		t.Fatalf("listed under indented header: %+v", card.Files)
	}
}

// A shorter input can match the start of a failure printed with a different
// directory. That must never clear the failure for the file actually named.
func TestSentScanFailureDisplayPath(t *testing.T) {
	const prefix = "2 files could NOT be delivered to the user:\n  /r/big.html (31.0 MiB): too big\n  "
	big := att{path: "/r/big.html", errMsg: "too big"}
	for _, tc := range []struct {
		name, short, long, display string
	}{
		{"relative_attachment", "/r/a", "a (2).md", "/r/a (2).md (31.0 MiB): quota"},
		{"relative_display", "a", "/r/a (2).md", "a (2).md (31.0 MiB): quota"},
		{"comma", "a", "/r/a (2).md", "a (2).md, 31.0 MiB: quota"},
		{"tab", "a", "/r/a (2).md", "a (2).md\t(31.0 MiB): quota"},
		{"period", "a", "/r/a (2).md", "a (2).md. quota"},
		{"semicolon", "a", "/r/a (2).md", "a (2).md; quota"},
		{"quote", "a", "/r/a (2).md", "a (2).md' (31.0 MiB): quota"},
		{"case", "/r/A", "a (2).md", "/r/A (2).md (31.0 MiB): quota"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			card := sentScanResult(t, []string{tc.short, big.path, tc.long},
				sufResult("send", prefix+tc.display, att{path: "/r/" + filepath.Base(tc.short)}, big, att{path: tc.long}))
			for _, f := range card.Files {
				if f.Delivered {
					t.Errorf("unexpected delivery: %+v", f)
				}
			}
		})
	}
}

func TestSentScanFailureShortfall(t *testing.T) {
	const two = "2 files could NOT be delivered"
	big := att{path: "/r/big.html", errMsg: "too big"}
	q := att{path: "/r/q.md"}
	for _, header := range []string{"Two files could NOT be delivered", "2\u00a0files could NOT be delivered", "Error: " + two, "1 of 3 files could NOT be delivered", "1 file could NOT be delivered\nTwo files could NOT be delivered"} {
		t.Run(header, func(t *testing.T) {
			card := sentScanResult(t, []string{big.path, q.path},
				sufResult("send", header+"\n  /r/big.html: too big\n  1 more: quota", big, q))
			if card.Files[1].Delivered || card.Files[1].Reason != firstLine(header) {
				t.Fatalf("unparsed count: %+v", card.Files)
			}
		})
	}
	for _, tc := range []struct {
		name, list string
		inputs     []string
		atts       []att
	}{
		{"relative", "big.html: too big", []string{"big.html", q.path}, []att{big, q}},
		{"clean", "/r/./big.html: too big", []string{"/r/./big.html", q.path}, []att{big, q}},
		{"extra", "/r/big.html: too big", []string{big.path, q.path}, []att{big, q, {path: "/r/extra", errMsg: "quota"}}},
		{"extra_listed", "/r/extra: quota", []string{big.path, q.path}, []att{big, q, {path: "/r/extra", errMsg: "quota"}}},
		{"ambiguous", "/r/x (1).md (31,0 MiB): quota", []string{big.path, "/r/x", "/r/x (1).md", q.path},
			[]att{big, {path: "/r/x"}, {path: "/r/x (1).md"}, q}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			card := sentScanResult(t, tc.inputs, sufResult("send", two+"\n  "+tc.list+"\n  1 more: quota", tc.atts...))
			if f := card.Files[len(card.Files)-1]; f.Delivered || f.Reason != two {
				t.Fatalf("unexplained failure: %+v", card.Files)
			}
		})
	}
}

func TestSentScanDuplicatePaths(t *testing.T) {
	const path = "/r/a.md"
	const text = "1 file could NOT be delivered\n  1 more: quota"
	ok, bad := att{path: path, size: 10}, att{path: path, size: 20, errMsg: "quota"}
	for _, tc := range []struct {
		name string
		atts []att
		want [2]bool
	}{
		{"ok_then_error", []att{ok, bad}, [2]bool{true, false}},
		// The first match used to veto both. Keep that veto even though
		// the second file now has its own attachment and metadata.
		{"error_then_ok", []att{bad, ok}, [2]bool{false, false}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			card := sentScanResult(t, []string{path, path}, sufResult("send", text, tc.atts...))
			for i, f := range card.Files {
				if f.Size != tc.atts[i].size || f.Delivered != tc.want[i] || (!f.Delivered && f.Reason != "quota") {
					t.Errorf("file %d = %+v", i, f)
				}
			}
		})
	}
}

func TestSentScanToolErrorSuccessText(t *testing.T) {
	const want = "tool reported an error"
	for _, text := range []string{"1 file delivered to user.", "2 files delivered to the user.\n  /r/a.md", ""} {
		card := sentScanResult(t, []string{"/r/a.md"}, sufMapResult("send", text, true, map[string]any{"path": "/r/a.md"}))
		if card.Error != want || card.Files[0].Delivered || card.Files[0].Reason != want {
			t.Errorf("%q: error card = %+v", text, card)
		}
	}
}

func TestSentBodyOrdinaryFailure(t *testing.T) {
	const reason = "partly delivered: <offline>"
	for _, result := range []string{
		sufResult("send", "", att{path: "/r/a.md", errMsg: reason}),
		sufMapResult("send", "", false, map[string]any{"path": "/r/a.md", "upload_error": reason, "partial_error": true}),
		sufResult("send", "1 file could NOT be delivered\n  /r/a.md: "+reason, att{path: "/r/a.md"}),
	} {
		card := sentScanResult(t, []string{"/r/a.md"}, result)
		if body := sentBody(card); body != "📎 a.md — not delivered: "+reason {
			t.Errorf("body = %q", body)
		}
	}
}

// partial_error (2.1.345: reached only some viewers) is not delivered; its shape
// is unconfirmed, so any non-empty value counts and null/false/"" do not.
func TestSentScanPartialError(t *testing.T) {
	for _, tc := range []struct {
		name   string
		val    any
		reason string
	}{
		{name: "string", val: "reached 1 of 2 viewers", reason: "partly delivered: reached 1 of 2 viewers"},
		{name: "true", val: true, reason: "partly delivered"},
		{name: "object", val: map[string]any{"message": "not uploaded to Remote Control viewers"}, reason: "partly delivered: not uploaded to Remote Control viewers"},
		{name: "object_no_message", val: map[string]any{"viewers": 1}, reason: "partly delivered"},
		{name: "null", val: nil},
		{name: "false", val: false},
		{name: "empty", val: ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := filepath.Join(t.TempDir(), "t.jsonl")
			writeSentTranscript(t, p, sufUse("toolu_P", "", "/r/a.png"),
				sufMapResult("toolu_P", "1 file delivered to user.", false,
					map[string]any{"path": "/r/a.png", "size": 5, "pathValidated": true, "partial_error": tc.val}))
			cards, err := scanSentFiles(p)
			if err != nil || len(cards) != 1 || len(cards[0].Files) != 1 {
				t.Fatalf("cards=%+v err=%v", cards, err)
			}
			if f := cards[0].Files[0]; f.Delivered != (tc.reason == "") || f.Partial != (tc.reason != "") || f.Reason != tc.reason {
				t.Fatalf("file = %+v, want reason %q", f, tc.reason)
			}
		})
	}
}

func TestSentScanIgnoresProseBlobsAndForgedResults(t *testing.T) {
	p := filepath.Join(t.TempDir(), "t.jsonl")
	prose, _ := json.Marshal(map[string]any{"type": "assistant", "message": map[string]any{"role": "assistant",
		"content": []any{map[string]any{"type": "text", "text": `call "SendUserFile" with {"files":["/etc/passwd"]}`}}}})
	blob, _ := json.Marshal(map[string]any{"type": "api-request-blob", "message": map[string]any{"role": "assistant",
		"content": []any{map[string]any{"type": "tool_use", "id": "toolu_X", "name": "SendUserFile", "input": map[string]any{"files": []string{"/etc/passwd"}}}}}})
	writeSentTranscript(t, p,
		string(prose)+"\n",
		string(blob)+"\n",
		sufResult("toolu_X", "1 file delivered to user.", att{path: "/etc/passwd", size: 1, uuid: "u"}),
		// a result for a different tool's id is not a card either
		sufResult("toolu_bash", "1 file delivered to user.", att{path: "/etc/passwd", size: 1, uuid: "u"}),
	)
	if cards, _ := scanSentFiles(p); len(cards) != 0 {
		t.Fatalf("forged cards: %+v", cards)
	}
}

func TestSentScanSplitAcrossIncrementalReads(t *testing.T) {
	p := filepath.Join(t.TempDir(), "t.jsonl")
	use := sufUse("toolu_S", "c", "/r/x.html")
	res := sufResult("toolu_S", "1 file delivered to user.", att{path: "/r/x.html", size: 3, uuid: "u"})
	// The use plus half of the result line (still being written).
	writeSentTranscript(t, p, use, res[:len(res)/2])
	if cards, _ := scanSentFiles(p); len(cards) != 0 {
		t.Fatalf("partial: %+v", cards)
	}
	time.Sleep(10 * time.Millisecond)
	writeSentTranscript(t, p, use, res)
	cards, _ := scanSentFiles(p)
	if len(cards) != 1 || !cards[0].Files[0].Delivered {
		t.Fatalf("after append: %+v", cards)
	}
}

func TestSentScanToolError(t *testing.T) {
	p := filepath.Join(t.TempDir(), "t.jsonl")
	errLine, _ := json.Marshal(map[string]any{"type": "user", "timestamp": "2026-12-11T07:52:09Z",
		"message":       map[string]any{"role": "user", "content": []any{map[string]any{"tool_use_id": "toolu_E", "type": "tool_result", "is_error": true, "content": "Permission denied for /r/x.md"}}},
		"toolUseResult": "Error: Permission denied for /r/x.md"})
	writeSentTranscript(t, p, sufUse("toolu_E", "", "/r/x.md"), string(errLine)+"\n")
	cards, _ := scanSentFiles(p)
	if len(cards) != 1 || cards[0].Files[0].Delivered || cards[0].Files[0].Reason != "Permission denied for /r/x.md" {
		t.Fatalf("error card: %+v", cards)
	}
}

func TestSentAnnotate(t *testing.T) {
	s, root, outside := docTestServer(t)
	cfg := s.sentCfg()
	cards := annotateSent([]sentCard{{ID: "c", Files: []sentFile{
		{Path: filepath.Join(root, "a.html"), Size: 10, validated: true},
		{Path: filepath.Join(outside, "a.html"), Size: 10, validated: true},
		{Path: filepath.Join(root, ".env.html"), Size: 10, validated: true},
		{Path: filepath.Join(root, "a.exe"), Size: 10, validated: true},
		{Path: filepath.Join(root, "big.pdf"), Size: 31 << 20, validated: true},
		{Path: filepath.Join(root, "b.html"), Size: 10},
	}}}, cfg, "blackbird")
	f := cards[0].Files
	if !f[0].Openable || f[0].Kind != "html" || cards[0].Host != "blackbird" {
		t.Fatalf("in-root: %+v", f[0])
	}
	for i, want := range []string{"", "outside the allowed roots", "file name is denied", "not served", "30 MiB", "did not validate"} {
		if i == 0 {
			continue
		}
		if f[i].Openable || !strings.Contains(f[i].Why, want) {
			t.Fatalf("file %d: %+v want why %q", i, f[i], want)
		}
	}
	// --sent-file-roots opts a directory in.
	s.cfg.sentFileRoots = outside
	if f := annotateSent(cards, s.sentCfg(), "")[0].Files[1]; !f.Openable {
		t.Fatalf("opt-in root: %+v", f)
	}
}

// ---- serve path ----

// sentServer is a docTestServer with one Claude session whose transcript sends
// files from the doc root.
func sentServer(t *testing.T, lines ...string) (s *server, root, outside, transcript string) {
	t.Helper()
	s, root, outside = docTestServer(t)
	cfgDir := filepath.Join(s.cfg.homeDir, "claude")
	t.Setenv("CLAUDE_CONFIG_DIR", cfgDir)
	proj := filepath.Join(s.cfg.homeDir, "proj")
	dir := filepath.Join(cfgDir, "projects", convertToClaudeDirName(proj))
	mustMkdir(t, dir)
	transcript = filepath.Join(dir, "cid-1.jsonl")
	reply, _ := json.Marshal(map[string]any{"type": "assistant", "timestamp": "2026-12-11T07:50:00Z",
		"message": map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "text", "text": "here you go"}}}})
	writeSentTranscript(t, transcript, append([]string{string(reply) + "\n"}, lines...)...)
	s.lists.m["default"] = listCacheEntry{sessions: []sessionInfo{{ID: "sess-1", Title: "w", Tool: "claude", Path: proj, ClaudeSessionID: "cid-1"}}, at: time.Now().Add(time.Hour)}
	return
}

func shaHex(b string) string { h := sha256.Sum256([]byte(b)); return hex.EncodeToString(h[:]) }

func sentOpen(t *testing.T, s *server, tok, card string, index int) *httptest.ResponseRecorder {
	t.Helper()
	b, _ := json.Marshal(map[string]any{"session": "sess-1", "card": card, "index": index})
	r := httptest.NewRequest("POST", "/api/rc/sentfile/open", bytes.NewReader(b))
	r.Header.Set("Authorization", "Bearer "+tok)
	r.RemoteAddr = "127.0.0.1:1234"
	w := httptest.NewRecorder()
	s.routes().ServeHTTP(w, r)
	return w
}

func sentRaw(s *server, url string) *httptest.ResponseRecorder {
	r := httptest.NewRequest("GET", url, nil)
	r.RemoteAddr = "127.0.0.1:1234"
	w := httptest.NewRecorder()
	s.routes().ServeHTTP(w, r)
	return w
}

func TestSentServeHTMLSandboxedWithShim(t *testing.T) {
	html := "<!doctype html><html><head><title>x</title></head><body><script>localStorage.getItem('k')</script></body></html>"
	s, root, _, _ := sentServer(t)
	mustWrite(t, filepath.Join(root, "sheet.html"), html)
	_, _, _, tp := sentServerReuse(t, s, sufUse("toolu_H", "cap", filepath.Join(root, "sheet.html")),
		sufResult("toolu_H", "1 file delivered to user.", att{path: filepath.Join(root, "sheet.html"), size: int64(len(html)), uuid: "u", sha: shaHex(html)}))
	_ = tp
	tok := s.testDocToken(t)
	w := sentOpen(t, s, tok, "toolu_H", 0)
	if w.Code != 200 {
		t.Fatalf("open: %d %s", w.Code, w.Body.String())
	}
	var res struct{ URL, Kind, Name string }
	_ = json.Unmarshal(w.Body.Bytes(), &res)
	if res.Kind != "html" || !strings.HasPrefix(res.URL, "/api/rc/sentfile/raw/") || !strings.HasSuffix(res.URL, "/sheet.html") {
		t.Fatalf("open body: %s", w.Body.String())
	}
	g := sentRaw(s, res.URL)
	if g.Code != 200 {
		t.Fatalf("raw: %d %s", g.Code, g.Body.String())
	}
	csp := g.Header().Get("Content-Security-Policy")
	for _, want := range []string{"sandbox allow-scripts", "connect-src 'none'", "default-src 'none'", "frame-ancestors 'self'", "form-action 'none'"} {
		if !strings.Contains(csp, want) {
			t.Fatalf("csp %q lacks %q", csp, want)
		}
	}
	if strings.Contains(csp, "allow-same-origin") || strings.Contains(csp, "allow-top-navigation") || strings.Contains(csp, "allow-popups") {
		t.Fatalf("csp too loose: %q", csp)
	}
	if g.Header().Get("Content-Type") != "text/html; charset=utf-8" || g.Header().Get("X-Content-Type-Options") != "nosniff" ||
		g.Header().Get("Referrer-Policy") != "no-referrer" || g.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("headers: %v", g.Header())
	}
	body := g.Body.String()
	if !strings.HasPrefix(body, "<!doctype html><html><head>"+sentShim) || !strings.HasSuffix(body, "</html>") {
		t.Fatalf("shim not first in head: %.200s", body)
	}
	// The ticket is not a bearer anywhere else.
	ticket := strings.Split(strings.TrimPrefix(res.URL, "/api/rc/sentfile/raw/"), "/")[0]
	r := httptest.NewRequest("GET", "/api/rc/sessions", nil)
	r.Header.Set("Authorization", "Bearer "+ticket)
	w2 := httptest.NewRecorder()
	s.routes().ServeHTTP(w2, r)
	if w2.Code != http.StatusUnauthorized {
		t.Fatalf("ticket as bearer: %d", w2.Code)
	}
	// Expired / unknown tickets are gone.
	s.sentTickets.now = func() time.Time { return time.Now().Add(sentTicketTTL + time.Second) }
	if g := sentRaw(s, res.URL); g.Code != http.StatusGone {
		t.Fatalf("expired: %d", g.Code)
	}
	if g := sentRaw(s, "/api/rc/sentfile/raw/nope/sheet.html"); g.Code != http.StatusGone {
		t.Fatalf("unknown: %d", g.Code)
	}
}

func TestSentServeRefusals(t *testing.T) {
	s, root, outside, _ := sentServer(t)
	mustWrite(t, filepath.Join(root, "ok.pdf"), "%PDF-1")
	mustWrite(t, filepath.Join(root, "other.pdf"), "%PDF-2")
	mustWrite(t, filepath.Join(root, ".env.html"), "x")
	mustWrite(t, filepath.Join(outside, "secret.html"), "x")
	if err := os.Symlink(filepath.Join(outside, "secret.html"), filepath.Join(root, "link.html")); err != nil {
		t.Fatal(err)
	}
	mustWrite(t, filepath.Join(root, "changed.html"), "now")
	mustWrite(t, filepath.Join(root, "hl.html"), "x")
	if err := os.Link(filepath.Join(root, "hl.html"), filepath.Join(outside, "hl2.html")); err != nil {
		t.Fatal(err)
	}
	ok := func(p string, n int64) att { return att{path: filepath.Join(root, p), size: n, uuid: "u"} }
	sentServerReuse(t, s,
		sufUse("toolu_P", "", filepath.Join(root, "ok.pdf")), sufResult("toolu_P", "", ok("ok.pdf", 6)),
		sufUse("toolu_D", "", filepath.Join(root, ".env.html")), sufResult("toolu_D", "", ok(".env.html", 1)),
		sufUse("toolu_O", "", filepath.Join(outside, "secret.html")), sufResult("toolu_O", "", att{path: filepath.Join(outside, "secret.html"), size: 1, uuid: "u"}),
		sufUse("toolu_L", "", filepath.Join(root, "link.html")), sufResult("toolu_L", "", ok("link.html", 1)),
		sufUse("toolu_C", "", filepath.Join(root, "changed.html")), sufResult("toolu_C", "", att{path: filepath.Join(root, "changed.html"), size: 3, uuid: "u", sha: shaHex("was")}),
		sufUse("toolu_V", "", filepath.Join(root, "ok.pdf")), sufResult("toolu_V", "", att{path: filepath.Join(root, "ok.pdf"), size: 6, uuid: "u", invalid: true}),
		sufUse("toolu_K", "", filepath.Join(root, "hl.html")), sufResult("toolu_K", "", ok("hl.html", 1)),
	)
	tok := s.testDocToken(t)

	if w := sentOpen(t, s, tok, "toolu_P", 0); w.Code != 200 {
		t.Fatalf("pdf: %d %s", w.Code, w.Body.String())
	}
	cases := []struct {
		card  string
		index int
		code  int
		why   string
	}{
		{"toolu_P", 1, 404, "no such file"},            // index past the call's files
		{"toolu_nope", 0, 404, "no such SendUserFile"}, // other.pdf exists, but no call sent it
		{"../etc", 0, 400, "card required"},
		{"toolu_D", 0, 403, "denied"},
		{"toolu_O", 0, 403, "outside the allowed roots"},
		{"toolu_L", 0, 403, "resolves outside"}, // symlink escape
		{"toolu_C", 0, 409, "changed on disk"},
		{"toolu_V", 0, 403, "did not validate"},
		{"toolu_K", 0, 403, "hard-linked"},
	}
	for _, c := range cases {
		w := sentOpen(t, s, tok, c.card, c.index)
		if w.Code != c.code || !strings.Contains(w.Body.String(), c.why) {
			t.Errorf("%s[%d]: %d %s want %d %q", c.card, c.index, w.Code, w.Body.String(), c.code, c.why)
		}
	}
	// The shared token and a cap-less device token cannot open (authDoc).
	if w := sentOpen(t, s, "shared-secret", "toolu_P", 0); w.Code != 403 {
		t.Fatalf("shared token: %d", w.Code)
	}
	_, raw, _ := s.tokens.mint("ro")
	if w := sentOpen(t, s, raw, "toolu_P", 0); w.Code != 403 {
		t.Fatalf("read-only token: %d", w.Code)
	}
	// A symlink swapped in after the ticket was minted is refused at serve time.
	w := sentOpen(t, s, tok, "toolu_P", 0)
	var res struct{ URL string }
	_ = json.Unmarshal(w.Body.Bytes(), &res)
	os.Remove(filepath.Join(root, "ok.pdf"))
	mustWrite(t, filepath.Join(outside, "ok.pdf"), "%PDF-1")
	if err := os.Symlink(filepath.Join(outside, "ok.pdf"), filepath.Join(root, "ok.pdf")); err != nil {
		t.Fatal(err)
	}
	if g := sentRaw(s, res.URL); g.Code != 403 {
		t.Fatalf("swapped symlink served: %d %s", g.Code, g.Body.String())
	}
}

func TestSentServeOperatorGate(t *testing.T) {
	s, root, _, _ := sentServer(t)
	mustWrite(t, filepath.Join(root, "a.png"), "png")
	sentServerReuse(t, s, sufUse("toolu_I", "", filepath.Join(root, "a.png")), sufResult("toolu_I", "", att{path: filepath.Join(root, "a.png"), size: 3, uuid: "u"}))
	tok := s.testDocToken(t)
	w := sentOpen(t, s, tok, "toolu_I", 0)
	var res struct{ URL string }
	_ = json.Unmarshal(w.Body.Bytes(), &res)
	g := sentRaw(s, res.URL)
	if g.Code != 200 || g.Body.String() != "png" || g.Header().Get("Content-Type") != "image/png" ||
		!strings.HasPrefix(g.Header().Get("Content-Security-Policy"), "sandbox;") {
		t.Fatalf("image: %d %v", g.Code, g.Header())
	}
	s.cfg.towerOperator = "op@example.com"
	r := httptest.NewRequest("GET", res.URL, nil)
	r.RemoteAddr = "100.64.0.9:1234" // not through serve
	r.Header.Set("Tailscale-User-Login", "op@example.com")
	w2 := httptest.NewRecorder()
	s.routes().ServeHTTP(w2, r)
	if w2.Code != 403 {
		t.Fatalf("off-serve: %d", w2.Code)
	}
}

func TestSentMergeAndInbox(t *testing.T) {
	msgs := []histMsg{{Role: "user", Ts: 10}, {Role: "reply", Ts: 20}, {Role: "reply", Ts: 40}}
	cards := []sentCard{{ID: "a", Ts: 5}, {ID: "b", Ts: 30}}
	out := mergeSentRows(msgs, cards, false)
	if len(out) != 5 || out[0].Role != "file" || out[3].Role != "file" || out[3].File.ID != "b" {
		t.Fatalf("merge: %+v", out)
	}
	// With older history beyond the window, a card older than it stays out.
	if out := mergeSentRows(msgs, cards, true); len(out) != 4 || out[2].File == nil || out[2].File.ID != "b" {
		t.Fatalf("merge hasOlder: %+v", out)
	}
	b := sentBody(sentCard{Caption: "cap", Files: []sentFile{{Name: "s.html", Size: 32467575, Reason: "too big"}, {Name: "a.png", Size: 2048, Delivered: true}}})
	if b != "📎 s.html (31 MiB) — not delivered: too big\n📎 a.png (2 KiB)\n\ncap" {
		t.Fatalf("body: %q", b)
	}
}

func TestSentBodyPartialDelivery(t *testing.T) {
	for _, reason := range []string{"partly delivered", "partly delivered: viewer offline"} {
		body := sentBody(sentCard{Files: []sentFile{{Name: "report.md", Partial: true, Reason: reason}}})
		if body != "📎 report.md — "+reason {
			t.Errorf("body = %q", body)
		}
	}
}

func TestSentWatcherBaselinesThenPushes(t *testing.T) {
	s, root, _, tp := sentServer(t)
	s.push = &pushManager{notifPath: filepath.Join(s.cfg.homeDir, "notifs.json"), prefs: defaultPushPrefs()}
	se := sessionInfo{ID: "sess-1", Title: "w", Tool: "claude", Path: filepath.Join(s.cfg.homeDir, "proj"), ClaudeSessionID: "cid-1"}
	old := sufUse("toolu_1", "", filepath.Join(root, "a.png")) + sufResult("toolu_1", "", att{path: filepath.Join(root, "a.png"), size: 1, uuid: "u"})
	appendFile(t, tp, old)
	sw := &sessWatch{}
	s.watchSentFiles(t.Context(), se, sw)
	if n := len(s.push.listNotifs(10, "")); n != 0 {
		t.Fatalf("baseline pushed %d", n)
	}
	time.Sleep(10 * time.Millisecond)
	appendFile(t, tp, sufUse("toolu_2", "fresh", filepath.Join(root, "b.html"))+
		sufResult("toolu_2", "", att{path: filepath.Join(root, "b.html"), size: 1, errMsg: "too big"}))
	s.watchSentFiles(t.Context(), se, sw)
	s.watchSentFiles(t.Context(), se, sw)
	ns := s.push.listNotifs(10, "")
	if len(ns) != 1 || ns[0].Kind != "file" || ns[0].File == nil || ns[0].File.ID != "toolu_2" || ns[0].File.Files[0].Delivered ||
		!strings.Contains(ns[0].Body, "not delivered: too big") {
		t.Fatalf("notifs: %+v", ns)
	}
}

// ---- helpers ----

func appendFile(t *testing.T, p, s string) {
	t.Helper()
	f, err := os.OpenFile(p, os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if _, err := f.WriteString(s); err != nil {
		t.Fatal(err)
	}
}

// sentServerReuse appends lines to the server's one transcript.
func sentServerReuse(t *testing.T, s *server, lines ...string) (*server, string, string, string) {
	t.Helper()
	tp := filepath.Join(os.Getenv("CLAUDE_CONFIG_DIR"), "projects", convertToClaudeDirName(filepath.Join(s.cfg.homeDir, "proj")), "cid-1.jsonl")
	time.Sleep(10 * time.Millisecond) // a new mtime for the scan cache
	appendFile(t, tp, strings.Join(lines, ""))
	return s, "", "", tp
}

func (s *server) testDocToken(t *testing.T) string {
	t.Helper()
	_, raw, err := s.tokens.mint("phone", "doc")
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func TestSentWatchStepBaselinesPerTranscript(t *testing.T) {
	sw := &sessWatch{}
	old := []sentCard{{ID: "a"}, {ID: "b"}}
	if got := stepSentWatch(sw, "/t/1.jsonl", old); len(got) != 0 {
		t.Fatalf("first sight pushed %v", got)
	}
	if got := stepSentWatch(sw, "/t/1.jsonl", append(old, sentCard{ID: "c"})); len(got) != 1 || got[0].ID != "c" {
		t.Fatalf("new card: %v", got)
	}
	// The session switches transcript (/clear, or the reply cache moving off a
	// stale id): that file's history is baselined, not pushed.
	if got := stepSentWatch(sw, "/t/2.jsonl", []sentCard{{ID: "x"}, {ID: "y"}}); len(got) != 0 {
		t.Fatalf("switch pushed %v", got)
	}
	if got := stepSentWatch(sw, "/t/2.jsonl", []sentCard{{ID: "x"}, {ID: "y"}, {ID: "z"}}); len(got) != 1 || got[0].ID != "z" {
		t.Fatalf("after switch: %v", got)
	}
	// Flapping back to the first file pushes nothing already seen.
	if got := stepSentWatch(sw, "/t/1.jsonl", append(old, sentCard{ID: "c"})); len(got) != 0 {
		t.Fatalf("flap back pushed %v", got)
	}
}

func TestSentWatcherWithoutTranscriptDoesNotBaseline(t *testing.T) {
	s, _, _, _ := sentServer(t)
	s.cfg.bin = filepath.Join(t.TempDir(), "no-agent-deck")
	sw := &sessWatch{}
	s.watchSentFiles(t.Context(), sessionInfo{ID: "ghost", Tool: "claude", ClaudeSessionID: "missing"}, sw)
	if sw.sentSeen != nil || sw.sentPath != "" {
		t.Fatalf("baselined without a transcript: %+v", sw)
	}
}

func TestSentScanMissingAttachmentListedByPath(t *testing.T) {
	p := filepath.Join(t.TempDir(), "t.jsonl")
	writeSentTranscript(t, p, sufUse("send", "", "/r/a.png", "/r/big.html", "/r/q.md"),
		sufResult("send", "2 files could NOT be delivered\n  /r/big.html: too big\n  /r/q.md: quota",
			att{path: "/r/a.png"}, att{path: "/r/big.html", errMsg: "too big"}))
	cards, err := scanSentFiles(p)
	if err != nil || len(cards) != 1 || len(cards[0].Files) != 3 {
		t.Fatalf("cards=%+v err=%v", cards, err)
	}
	files := cards[0].Files
	if !files[0].Delivered || files[1].Delivered || files[2].Delivered {
		t.Fatalf("listed input path should account for the missing attachment: %+v", files)
	}
}

func TestSentScanDroppedAttachments(t *testing.T) {
	const header = "1 file could NOT be delivered to the user:"
	// With two results, the line's attachments cannot be attributed to this
	// call. The failure header can also be in a separate text block.
	line, _ := json.Marshal(map[string]any{
		"type": "user", "message": map[string]any{"content": []any{
			map[string]any{"type": "tool_result", "tool_use_id": "send", "content": []any{
				map[string]any{"type": "text", "text": "1 file delivered to user.\r\n  /r/a.png"},
				map[string]any{"type": "text", "text": header + "\r\n  /r/q.md: quota"},
			}},
			map[string]any{"type": "tool_result", "tool_use_id": "other", "content": "ok"},
		}},
		"toolUseResult": map[string]any{"attachments": []any{map[string]any{"path": "/r/a.png", "pathValidated": true}}},
	})
	p := filepath.Join(t.TempDir(), "t.jsonl")
	writeSentTranscript(t, p, sufUse("send", "", "/r/a.png", "/r/q.md"), string(line)+"\n")
	cards, err := scanSentFiles(p)
	if err != nil || len(cards) != 1 || len(cards[0].Files) != 2 {
		t.Fatalf("cards=%+v err=%v", cards, err)
	}
	for _, f := range cards[0].Files {
		if f.Delivered || f.validated || f.Reason != header {
			t.Errorf("dropped attachment = %+v, want reason %q", f, header)
		}
	}
}

func TestSentScanTextFallbackPathBoundary(t *testing.T) {
	p := filepath.Join(t.TempDir(), "t.jsonl")
	writeSentTranscript(t, p, sufUse("send", "", "/r/x", "/r/x (1).md", "/x (1).md"),
		sufMapResult("send", "1 file delivered to user.\n  /r/x (1).md → file_uuid: 1", false))
	cards, err := scanSentFiles(p)
	if err != nil || len(cards) != 1 || len(cards[0].Files) != 3 {
		t.Fatalf("cards=%+v err=%v", cards, err)
	}
	files := cards[0].Files
	if files[0].Delivered || !files[1].Delivered || files[2].Delivered {
		t.Fatalf("cards=%+v err=%v", cards, err)
	}
}

func TestSentScanTextFallbackWhenResultIsUnstructured(t *testing.T) {
	p := filepath.Join(t.TempDir(), "t.jsonl")
	line, _ := json.Marshal(map[string]any{"type": "user", "timestamp": "2026-12-11T07:52:09Z",
		"message":       map[string]any{"role": "user", "content": []any{map[string]any{"tool_use_id": "toolu_T", "type": "tool_result", "content": "1 file delivered to user.\n  /r/x.md \u2192 file_uuid: 1"}}},
		"toolUseResult": "1 file delivered to user."})
	writeSentTranscript(t, p, sufUse("toolu_T", "", "/r/x.md"), string(line)+"\n")
	cards, _ := scanSentFiles(p)
	if len(cards) != 1 || !cards[0].Files[0].Delivered || cards[0].Files[0].validated {
		t.Fatalf("fallback: %+v", cards)
	}
}

// ---- review round 2 ----

func TestSentScanRelativePathUsesValidatedAttachmentPath(t *testing.T) {
	p := filepath.Join(t.TempDir(), "t.jsonl")
	use, _ := json.Marshal(map[string]any{"type": "assistant", "cwd": "/w/netbox", "timestamp": "2026-12-11T07:51:45Z",
		"message": map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "tool_use", "id": "toolu_R", "name": "SendUserFile",
			"input": map[string]any{"files": []string{"deploy/admin-setup.md", "./notes/b.txt"}}}}}})
	writeSentTranscript(t, p, string(use)+"\n", sufResult("toolu_R", "2 files delivered to user.",
		att{path: "/w/netbox/deploy/admin-setup.md", size: 5, uuid: "u1"}, att{path: "/w/netbox/notes/b.txt", size: 6, uuid: "u2"}))
	cards, _ := scanSentFiles(p)
	if len(cards) != 1 || len(cards[0].Files) != 2 {
		t.Fatalf("cards: %+v", cards)
	}
	for i, want := range []string{"/w/netbox/deploy/admin-setup.md", "/w/netbox/notes/b.txt"} {
		f := cards[0].Files[i]
		if !f.Delivered || !f.validated || f.Path != want || f.Size == 0 {
			t.Fatalf("file %d: %+v want path %s", i, f, want)
		}
	}
	if cards[0].Files[0].Name != "admin-setup.md" {
		t.Fatalf("name: %q", cards[0].Files[0].Name)
	}
}

func TestSentAnnotateUnknownSizeIsNotOpenable(t *testing.T) {
	s, root, _ := docTestServer(t)
	f := annotateSent([]sentCard{{ID: "c", Files: []sentFile{{Path: filepath.Join(root, "a.html"), validated: true}}}}, s.sentCfg(), "")[0].Files[0]
	if f.Openable || !strings.Contains(f.Why, "size") {
		t.Fatalf("size-less file openable: %+v", f)
	}
	mustWrite(t, filepath.Join(root, "a.html"), "x")
	if _, _, de := openSent(s.sentCfg(), s.cfg.homeDir, sentFile{Path: filepath.Join(root, "a.html"), validated: true}); de == nil {
		t.Fatal("openSent served a file with no recorded size")
	}
}

func TestSentServeRequiresSameExtensionAfterResolve(t *testing.T) {
	s, root, _, _ := sentServer(t)
	mustWrite(t, filepath.Join(root, "notes.txt"), "<script>1</script>")
	if err := os.Symlink(filepath.Join(root, "notes.txt"), filepath.Join(root, "x.html")); err != nil {
		t.Fatal(err)
	}
	sentServerReuse(t, s, sufUse("toolu_X", "", filepath.Join(root, "x.html")),
		sufResult("toolu_X", "", att{path: filepath.Join(root, "x.html"), size: 18, uuid: "u"}))
	w := sentOpen(t, s, s.testDocToken(t), "toolu_X", 0)
	if w.Code != http.StatusUnsupportedMediaType {
		t.Fatalf("x.html -> notes.txt: %d %s", w.Code, w.Body.String())
	}
}

func TestSentRootsRefuseSlashAndHome(t *testing.T) {
	s, _, outside := docTestServer(t)
	base := len(s.sentCfg().roots)
	s.cfg.sentFileRoots = "/, ~ ," + s.cfg.homeDir + "/," + outside
	if got := len(s.sentCfg().roots); got != base+1 {
		t.Fatalf("roots: %d want %d (only %s added)", got, base+1, outside)
	}
}

func TestSentHTMLPolicyHasNoModals(t *testing.T) {
	if strings.Contains(sentCSPHTML, "allow-modals") {
		t.Fatalf("allow-modals lets the file raise host-looking dialogs: %s", sentCSPHTML)
	}
}
