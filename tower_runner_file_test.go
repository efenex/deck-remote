package main

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// Runner files (tower_runner_file.go): what blocks the Face ID, and the one read endpoint. Made-up
// data; verify's answer is patched per case, `runner show` gives the bytes in fr.disk.

type fileRig struct {
	*pkEnv
	st     *runnerStub
	tok    string
	auth   *softAuth
	disk   map[string]string
	showRC int
	patch  func(v, runner, source map[string]any)
}

const (
	fileMain   = "import helper\nprint('<b>hi</b>')\n"
	fileHelper = "X = 1\n"
)

// fileList is written out as the interface says, not with the code under test.
var fileList = hexSum(fmt.Sprintf("run-bang-file/v2\ncopy locked\ninterpreter python3\narg --check\nfile %s %d hello.py\nfile %s %d helper.py\n",
	hexSum(fileMain), len(fileMain), hexSum(fileHelper), len(fileHelper)))

func hexSum(s string) string { h := sha256.Sum256([]byte(s)); return hex.EncodeToString(h[:]) }

func fileVerify() map[string]any {
	entry := func(name, text string) any {
		return map[string]any{"name": name, "sha256": hexSum(text), "size": len(text)}
	}
	return map[string]any{
		"source": map[string]any{"kind": "file", "v": 2, "copy": "locked", "host": "testbox", "path": "/home/op/runs/hello.py", "sha256": fileList, "interpreter": "python3", "args": []string{"--check"},
			"files": []any{entry("hello.py", fileMain), entry("helper.py", fileHelper)}, "rerun": "no",
			"about": map[string]any{"goal": "print a greeting", "eta": "5 s", "asks": "nothing", "reader": "session b", "report": map[string]any{"path": "/r/hello.md", "sha256": hexSum("ok")}, "undo": "nothing to undo"}},
		"kind": "file", "line": "/usr/bin/python3 -I /home/op/runs/hello.py --check", "here": "testbox", "mode": "faceid", "policy": map[string]any{"ok": true},
		"file": "ok", "look_first": false, "needs_arm": false,
		"elevation": map[string]any{"state": "none"},
	}
}

func newFileRig(t *testing.T) *fileRig {
	e, st := runnerServer(t)
	fr := &fileRig{pkEnv: e, st: st, disk: map[string]string{"hello.py": fileMain, "helper.py": fileHelper}}
	e.s.towerExec = func(ctx context.Context, argv []string) (int, string) {
		if argv[3] == "runner" && argv[4] == "show" {
			st.mu.Lock()
			defer st.mu.Unlock()
			st.calls = append(st.calls, argv)
			return fr.showRC, jsonStr(map[string]any{"refused": "runner-file-linked", "b64": base64.StdEncoding.EncodeToString([]byte(fr.disk[argvFlag(argv, "--name")]))}) + "\n"
		}
		rc, out := st.exec(ctx, argv)
		if argv[3] != "verify" {
			return rc, out
		}
		var v map[string]any
		_ = json.Unmarshal([]byte(out), &v)
		rn := fileVerify()
		if fr.patch != nil {
			fr.patch(v, rn, rn["source"].(map[string]any))
		}
		v["runner"] = rn
		return rc, jsonStr(v) + "\n"
	}
	e.h = e.s.routes()
	fr.tok, fr.auth = mintTok(t, e.s, "phone", "act", "run:mut"), newSoftAuth(t)
	e.enrol(fr.auth, fr.tok)
	return fr
}

func (fr *fileRig) challenge(tok, sum, mode string) *httptest.ResponseRecorder {
	return fr.req("POST", "/api/rc/tower/runner/challenge", tok, map[string]any{"ask": "ask1", "rev": armRev, "source_sha256": sum, "mode": mode})
}

func (fr *fileRig) text(name string, opt ...func(*http.Request)) *httptest.ResponseRecorder {
	return fr.req("GET", "/api/rc/tower/runner/text?ask=ask1&rev="+armRev+"&name="+name, fr.tok, nil, opt...)
}

func (fr *fileRig) calls(sub string) (n int) {
	for _, c := range fr.st.runnerCalls() {
		if c[4] == sub {
			n++
		}
	}
	return n
}

// A file with one side file starts, with Face ID alone and with Face ID under a Vault login. Which
// one is verify's choice.
func TestRunnerFileStart(t *testing.T) {
	for _, mode := range []string{"faceid", "vault"} {
		t.Run(mode, func(t *testing.T) {
			fr := newFileRig(t)
			if mode == "vault" {
				armed := "missing"
				fr.patch = func(v, rn, _ map[string]any) {
					rn["needs_arm"] = true
					rn["mode"] = "vault"
					v["seq"].(map[string]any)["arm"] = map[string]any{"state": armed}
				}
				expectCode(t, "phone without run:prog", fr.challenge(fr.tok, fileList, mode), 403, "run:prog")
				fr.tok = runnerTok(t, fr.pkEnv)
				fr.auth = newSoftAuth(t)
				fr.enrol(fr.auth, fr.tok)
				expectCode(t, "no Vault login yet", fr.challenge(fr.tok, fileList, mode), 403, "arm-missing")
				armed = "armed"
			}
			fr.auth.count++
			as := fr.auth.get(t, fr.options(fr.challenge(fr.tok, fileList, mode)))
			expectCode(t, "start", fr.runnerStart(fr.tok, as), 202, runnerElev)
			for _, c := range fr.st.runnerCalls() {
				if c[4] == "start" && argvFlag(c, "--expect-mode") != mode {
					t.Fatalf("argv %q", c)
				}
			}
			if fr.calls("start") != 1 {
				t.Fatalf("starts: %v", fr.st.runnerCalls())
			}
		})
	}
}

// Each of these gets no Face ID options and no start, whatever the app shows.
func TestRunnerFileRefusals(t *testing.T) {
	src := func(k string, val any) func(_, _, s map[string]any) {
		return func(_, _, s map[string]any) { s[k] = val }
	}
	rn := func(k string, val any) func(_, r, _ map[string]any) {
		return func(_, r, _ map[string]any) { r[k] = val }
	}
	refused := func(code string) func(_, r, _ map[string]any) {
		return rn("policy", map[string]any{"ok": false, "code": code})
	}
	file := func(name, sum string, size int) any { return map[string]any{"name": name, "sha256": sum, "size": size} }
	ok := hexSum(fileMain)
	many := func(n int) (out []any) {
		for i := range n {
			out = append(out, file(fmt.Sprintf("f%d.py", i), ok, 9))
		}
		out[0] = file("hello.py", ok, 9)
		return out
	}
	cases := map[string]struct {
		patch func(v, r, s map[string]any)
		want  string
	}{
		"setting off":             {refused("runner-files-off"), "runner-files-off"},
		"wrong host":              {refused("runner-files-host"), "runner-files-host"},
		"no policy":               {rn("policy", nil), "runner-files-policy"},
		"files changed":           {rn("file", "runner-file-linked"), "runner-file-linked"},
		"files not checked":       {rn("file", ""), "runner-file-changed"},
		"look first":              {rn("look_first", true), "look-first"},
		"unknown kind":            {src("kind", "tree"), "runner-kind"},
		"earlier version":         {src("v", 1), "runner-kind"},
		"later version":           {src("v", 3), "runner-kind"},
		"no copy named":           {src("copy", nil), "which copy"},
		"unknown copy":            {src("copy", "open"), "which copy"},
		"another copy than read":  {src("copy", "private"), "runner-file-contradiction"},
		"no kind, more keys":      {func(_, _, s map[string]any) { delete(s, "kind") }, "runner-kind"},
		"unknown key":             {src("cwd", "/"), "runner-kind"},
		"no command":              {rn("line", ""), "give: command"},
		"no machine":              {func(_, r, s map[string]any) { r["here"], s["host"] = "", "" }, "machine"},
		"no second-run answer":    {src("rerun", "perhaps"), "second run"},
		"no interpreter":          {src("interpreter", "perl"), "interpreter"},
		"no arguments":            {src("args", nil), "arguments"},
		"no mode":                 {rn("mode", "off"), "Face ID or Vault"},
		"no list checksum":        {src("sha256", strings.ToUpper(fileList)), "runner"},
		"no files":                {src("files", []any{}), "files"},
		"path in a file name":     {src("files", []any{file("../hello.py", ok, 9)}), "files"},
		"same name twice":         {src("files", []any{file("hello.py", ok, 9), file("hello.py", ok, 9)}), "files"},
		"file without size":       {src("files", []any{file("hello.py", ok, -1)}), "files"},
		"file without sum":        {src("files", []any{file("hello.py", "", 9)}), "files"},
		"path of another file":    {src("path", "/home/op/runs/other.py"), "path"},
		"path with dots":          {src("path", "/home/op/../op/hello.py"), "path"},
		"vault, says no arm":      {rn("mode", "vault"), "runner-file-contradiction"},
		"faceid, says arm":        {rn("needs_arm", true), "runner-file-contradiction"},
		"another command":         {rn("line", "/usr/bin/python3 -I /home/op/runs/hello.py"), "runner-file-contradiction"},
		"another argument":        {src("args", []string{"--all"}), "runner-file-contradiction"},
		"another checksum":        {src("files", []any{file("hello.py", hexSum("x"), len(fileMain)), file("helper.py", hexSum(fileHelper), len(fileHelper))}), "runner-file-contradiction"},
		"here is elsewhere":       {rn("here", "otherbox"), "runner-files-host"},
		"file over 5 MB":          {src("files", []any{file("hello.py", ok, 5<<20+1)}), "files"},
		"eleven files":            {src("files", many(11)), "files"},
		"no word on last start":   {rn("look_first", nil), "last start"},
		"no word on Vault":        {rn("needs_arm", nil), "Vault login"},
		"report without path":     {func(_, _, s map[string]any) { s["about"].(map[string]any)["report"] = map[string]any{"sha256": ok} }, "reader's report"},
		"path not absolute":       {src("path", "hello.py"), "path"},
		"block says no kind":      {rn("kind", nil), "runner-kind"},
		"older source, kind file": {rn("source", map[string]any{"path": "/home/op/runs/hello.py", "sha256": fileList}), "runner-kind"},
		"report without sum":      {func(_, _, s map[string]any) { s["about"].(map[string]any)["report"] = map[string]any{"path": "/r"} }, "reader's report"},
	}
	for field, name := range map[string]string{"goal": "goal", "eta": "how long", "asks": "what it asks", "reader": "who read it", "undo": "the way back"} {
		cases["no "+field] = struct {
			patch func(v, r, s map[string]any)
			want  string
		}{func(_, _, s map[string]any) { s["about"].(map[string]any)[field] = " " }, name}
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			fr := newFileRig(t)
			fr.auth.count++
			as := fr.auth.get(t, fr.options(fr.challenge(fr.tok, fileList, "faceid"))) // good when asked …
			fr.patch = c.patch
			w := fr.challenge(fr.tok, fileList, "faceid")
			if w.Code < 400 || !strings.Contains(w.Body.String(), c.want) || strings.Contains(w.Body.String(), "options") {
				t.Fatalf("challenge: %d %s, want %q", w.Code, w.Body, c.want)
			}
			if w = fr.runnerStart(fr.tok, as); w.Code < 400 || fr.calls("start") != 0 { // … not when started
				t.Fatalf("start: %d %s", w.Code, w.Body)
			}
		})
	}
}

// The phone must have shown this very file and this approval: an app from before runner files sends
// neither, and a setting that changes between Face ID and start needs a new one.
func TestRunnerFileNotShown(t *testing.T) {
	fr := newFileRig(t)
	expectCode(t, "older app", fr.runnerChallenge(fr.tok, armRev), 409, "runner-file-not-shown")
	expectCode(t, "other list", fr.challenge(fr.tok, hexSum("x"), "faceid"), 409, "runner-file-not-shown")
	expectCode(t, "other mode", fr.challenge(fr.tok, fileList, "vault"), 409, "runner-files-mode-changed")
	expectCode(t, "no mode", fr.challenge(fr.tok, fileList, ""), 409, "runner-file-not-shown")

	tok := runnerTok(t, fr.pkEnv)
	auth := newSoftAuth(t)
	fr.enrol(auth, tok)
	auth.count++
	as := auth.get(t, fr.options(fr.challenge(tok, fileList, "faceid")))
	fr.patch = func(v, rn, _ map[string]any) {
		rn["needs_arm"] = true
		rn["mode"] = "vault"
		v["seq"].(map[string]any)["arm"] = map[string]any{"state": "armed"}
	}
	expectCode(t, "mode changed after Face ID", fr.runnerStart(tok, as), 409, "runner-files-mode-changed")
	if fr.calls("start") != 0 {
		t.Fatal("started")
	}
}

func TestRunnerText(t *testing.T) {
	fr := newFileRig(t)
	for name, want := range fr.disk {
		w := fr.text(name)
		var got struct {
			Name, SHA256, Text string
			Size               int
		}
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &got) != nil || got.Text != want || got.Name != name || got.SHA256 != hexSum(want) || got.Size != len(want) {
			t.Fatalf("%s: %d %s", name, w.Code, w.Body)
		}
		if ct := w.Header().Get("Content-Type"); !strings.HasPrefix(ct, "application/json") || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("headers %v", w.Header())
		}
	}
	lines := fr.logLines("runner/text")
	if len(lines) != 2 || lines[0]["allowed"] != true || strings.Contains(jsonStr(lines[0])+jsonStr(lines[1]), "greeting") || strings.Contains(jsonStr(lines), "print(") {
		t.Fatalf("log %v", lines)
	}
}

func TestRunnerTextRefusals(t *testing.T) {
	fr := newFileRig(t)
	read := func(what string, code int, want string, w *httptest.ResponseRecorder) {
		t.Helper()
		if w.Code != code || !strings.Contains(w.Body.String(), want) || strings.Contains(w.Body.String(), "\"text\"") || strings.Contains(w.Body.String(), "helper") {
			t.Errorf("%s: %d %s, want %d %q", what, w.Code, w.Body, code, want)
		}
	}
	for _, name := range []string{"..%2Fhello.py", "%2Fetc%2Fpasswd", "a%2Fhello.py", "..", ".", "", "-hello.py", "hello.py%00", "hello.py%0A", ".hello.py", "hello%5Cx"} {
		read("name "+name, 400, "plain name", fr.text(name))
	}
	read("not listed", 404, "no-such-file", fr.text("passwd"))
	read("other case", 404, "no-such-file", fr.text("Hello.py"))
	read("other revision", 409, "seq-rev-changed", fr.req("GET", "/api/rc/tower/runner/text?ask=ask1&rev=0123456789abcdef&name=hello.py", fr.tok, nil))
	read("no run:mut", 403, "run:mut", fr.req("GET", "/api/rc/tower/runner/text?ask=ask1&rev="+armRev+"&name=hello.py", mintTok(t, fr.s, "ro", "act", "run:ro"), nil))
	if n := fr.calls("show"); n != 0 {
		t.Fatalf("%d reads for refused requests", n)
	}
	good := fr.disk["hello.py"]
	for what, text := range map[string]string{"changed": strings.Replace(good, "hi", "ho", 1), "longer": good + "\n", "empty": ""} {
		fr.disk["hello.py"] = text
		read(what, 409, "runner-file-changed", fr.text("hello.py"))
	}
	fr.disk["hello.py"] = good
	fr.patch = func(_, _, s map[string]any) { s["files"].([]any)[0].(map[string]any)["size"] = len(good) + 1 }
	read("other size", 409, "runner-file-changed", fr.text("hello.py"))
	for what, raw := range map[string]string{"not UTF-8": "a\xff", "NUL": "a\x00b"} {
		fr.disk["hello.py"] = raw
		fr.patch = func(_, _, s map[string]any) {
			f := s["files"].([]any)[0].(map[string]any)
			f["sha256"], f["size"] = hexSum(raw), len(raw)
		}
		read(what, 415, "runner-file-not-text", fr.text("hello.py"))
	}
	fr.patch = func(v, _, _ map[string]any) { v["seq"].(map[string]any)["sig"] = "tampered" }
	read("bad signature", 403, "sig-tampered", fr.text("hello.py"))
	fr.patch = func(v, _, _ map[string]any) { v["status"] = "closed" }
	read("closed ask", 404, "not-open", fr.text("hello.py"))
	fr.patch = func(_, rn, _ map[string]any) {
		rn["source"] = map[string]any{"path": "/home/op/hello.py", "sha256": fileList}
	}
	read("older runner", 404, "not-a-runner", fr.text("hello.py"))
}

// The setting moves to vault while the sheet still says Face ID: the answer is about the setting,
// not about a Vault login or a capability the operator never saw.
func TestRunnerFileModeMoved(t *testing.T) {
	fr := newFileRig(t) // this phone has no run:prog
	fr.auth.count++
	as := fr.auth.get(t, fr.options(fr.challenge(fr.tok, fileList, "faceid")))
	fr.patch = func(_, rn, _ map[string]any) { rn["needs_arm"], rn["mode"] = true, "vault" }
	expectCode(t, "challenge", fr.challenge(fr.tok, fileList, "faceid"), 409, "runner-files-mode-changed")
	expectCode(t, "start", fr.req("POST", "/api/rc/tower/runner/start", fr.tok, map[string]any{"ask": "ask1", "rev": armRev, "mode": "faceid", "assertion": as}), 409, "runner-files-mode-changed")
	fr.patch = func(_, rn, _ map[string]any) {
		rn["mode"], rn["policy"] = "off", map[string]any{"ok": false, "code": "runner-files-off"}
	}
	expectCode(t, "off says off", fr.challenge(fr.tok, fileList, "faceid"), 403, "runner-files-off")
	if fr.calls("start") != 0 {
		t.Fatal("started")
	}
}

// An empty side file is a valid file.
func TestRunnerFileEmptySideFile(t *testing.T) {
	fr := newFileRig(t)
	fr.disk["helper.py"] = ""
	sum := hexSum(fmt.Sprintf("run-bang-file/v2\ncopy locked\ninterpreter python3\narg --check\nfile %s %d hello.py\nfile %s 0 helper.py\n", hexSum(fileMain), len(fileMain), hexSum("")))
	fr.patch = func(_, _, s map[string]any) {
		f := s["files"].([]any)[1].(map[string]any)
		f["sha256"], f["size"], s["sha256"] = hexSum(""), 0, sum
	}
	expectCode(t, "challenge", fr.challenge(fr.tok, sum, "faceid"), 200, "options")
	expectCode(t, "text", fr.text("helper.py"), 200, `"text":""`)
}

// The read call names ask, revision and file; tower's own refusal comes through, without text.
func TestRunnerTextCall(t *testing.T) {
	fr := newFileRig(t)
	expectCode(t, "text", fr.text("helper.py"), 200, "X = 1")
	wantArgv(t, fr.pkEnv, fr.st.runnerCalls()[0], "show", "--ask", "ask1", "--expect-rev", armRev, "--name", "helper.py")
	fr.showRC = 3
	if w := fr.text("helper.py"); w.Code != 403 || !strings.Contains(w.Body.String(), "runner-file-linked") || strings.Contains(w.Body.String(), "X = 1") {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
}
