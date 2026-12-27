package main

// Runner files, deck-remote side (tower reports/runbang-runner-file-design-1223.md, slice 3;
// interface: tower reports/runbang-runner-file-1223/interface.md v1).
//
// A runner ask whose signed `source` has kind "file" runs one fixed file plus the files listed with
// it. Tower decides (its file_policy) and runs; here we refuse what the sheet could not have shown
// honestly, and hand out the exact text of a signed file:
//
//   GET /api/rc/tower/runner/text?ask=&rev=&name=   one file of the signed list, as text. The caller
//        names it, never a path. Tower does the one safe read (`run_bang.py runner show`); the bytes
//        are hashed again here against the signed list, and nothing leaves on a difference.
//
// Older runners have a source of exactly path and sha256 and do not come through here.

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"path/filepath"
	"regexp"
	"strings"
	"unicode/utf8"
)

const (
	runnerFileMaxSize  = 5 << 20 // design section 4: 5 MB each, 10 files
	runnerFileMaxFiles = 10
)

// runnerNameRe is a plain file name: no slash, no leading dot or dash, printable ASCII without spaces.
var runnerNameRe = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9._+-]{0,127}$`)

type runnerListed struct {
	Name   string `json:"name"`
	SHA256 string `json:"sha256"`
	Size   int64  `json:"size"`
}

// runnerFileSource is the signed source of a runner file. Every key is known: another one is refused.
type runnerFileSource struct {
	Kind        string         `json:"kind"`
	V           int            `json:"v"`
	Copy        string         `json:"copy"` // locked | private: which copy runs
	Host        string         `json:"host"`
	Path        string         `json:"path"`
	SHA256      string         `json:"sha256"` // over the whole list, the interpreter and the arguments
	Interpreter string         `json:"interpreter"`
	Args        []string       `json:"args"`
	Files       []runnerListed `json:"files"` // main file first
	About       struct {
		Goal   string `json:"goal"`
		ETA    string `json:"eta"`
		Asks   string `json:"asks"`
		Reader string `json:"reader"`
		Report struct {
			Path   string `json:"path"`
			SHA256 string `json:"sha256"`
		} `json:"report"`
		Undo string `json:"undo"`
	} `json:"about"`
	Rerun string `json:"rerun"`
}

// runnerFileBlock is what verify says about a runner file besides the signed source.
type runnerFileBlock struct {
	Kind   string          `json:"kind"`
	Source json.RawMessage `json:"source"`
	Line   string          `json:"line"`
	Here   string          `json:"here"` // the machine verify ran on; source.host is the one the ask is for
	Mode   string          `json:"mode"` // the setting now: off | faceid | vault
	File   string          `json:"file"` // "ok", or why the files on disk are not the signed ones
	Policy struct {
		OK   bool   `json:"ok"`
		Code string `json:"code"`
	} `json:"policy"`
	NeedsArm  *bool `json:"needs_arm"` // nil: not said, and that blocks
	LookFirst *bool `json:"look_first"`
}

type runnerFile struct {
	src runnerFileSource
	blk runnerFileBlock
}

// runnerFile reads verify's block. (nil, "") is an older runner: a source of exactly path and
// sha256. Anything else that is not a complete v1 runner file is a refusal, never an older runner.
func (v *runVerify) runnerFile() (*runnerFile, string) {
	var f runnerFile
	var keys map[string]json.RawMessage
	if json.Unmarshal(v.Runner, &f.blk) != nil || json.Unmarshal(f.blk.Source, &keys) != nil {
		return nil, "runner-kind"
	}
	_, path := keys["path"]
	_, sum := keys["sha256"]
	if f.blk.Kind == "" && len(keys) == 2 && path && sum {
		return nil, ""
	}
	dec := json.NewDecoder(bytes.NewReader(f.blk.Source))
	dec.DisallowUnknownFields()
	if dec.Decode(&f.src) != nil || f.blk.Kind != "file" || f.src.Kind != "file" || f.src.V != 2 {
		return nil, "runner-kind"
	}
	return &f, ""
}

// missing names what the sheet must show and verify does not give. The sheet has the same list
// (runner.js fileModel); this one holds for a phone with an older or a changed app.
func (f *runnerFile) missing() []string {
	var out []string
	need := func(name string, ok bool) {
		if !ok {
			out = append(out, name)
		}
	}
	text := func(name, v string) { need(name, strings.TrimSpace(v) != "") }
	s := f.src
	text("command", f.blk.Line)
	text("machine", s.Host)
	text("goal", s.About.Goal)
	text("how long", s.About.ETA)
	text("what it asks", s.About.Asks)
	text("who read it", s.About.Reader)
	need("reader's report", s.About.Report.Path != "" && runSHARe.MatchString(s.About.Report.SHA256))
	text("the way back", s.About.Undo)
	need("second run", s.Rerun == "no" || s.Rerun == "safe" || s.Rerun == "checkpoints")
	need("last start", f.blk.LookFirst != nil)
	need("Vault login", f.blk.NeedsArm != nil)
	need("which copy", s.Copy == "locked" || s.Copy == "private")
	need("interpreter", s.Interpreter == "python3" || s.Interpreter == "bash")
	need("arguments", s.Args != nil)
	need("checksum", runSHARe.MatchString(s.SHA256))
	need("Face ID or Vault", f.blk.Mode == "faceid" || f.blk.Mode == "vault")
	files := len(s.Files) > 0 && len(s.Files) <= runnerFileMaxFiles
	seen := map[string]bool{}
	for _, x := range s.Files {
		files = files && runnerNameRe.MatchString(x.Name) && !seen[x.Name] && runSHARe.MatchString(x.SHA256) && x.Size >= 0 && x.Size <= runnerFileMaxSize
		seen[x.Name] = true
	}
	need("files", files)
	need("path", files && filepath.IsAbs(s.Path) && filepath.Clean(s.Path) == s.Path && filepath.Base(s.Path) == s.Files[0].Name)
	return out
}

// listSum is the checksum the signature must carry: over the copy, the files, the interpreter and the arguments.
func (f *runnerFile) listSum() string {
	var b strings.Builder
	b.WriteString("run-bang-file/v2\ncopy " + f.src.Copy + "\ninterpreter " + f.src.Interpreter + "\n")
	for _, a := range f.src.Args {
		b.WriteString("arg " + a + "\n")
	}
	for _, x := range f.src.Files {
		fmt.Fprintf(&b, "file %s %d %s\n", x.SHA256, x.Size, x.Name)
	}
	sum := sha256.Sum256([]byte(b.String()))
	return hex.EncodeToString(sum[:])
}

// line is the command these signed fields stand for; the sheet must not show another one.
func (f *runnerFile) line() string {
	start := "/usr/bin/bash --noprofile --norc "
	if f.src.Interpreter == "python3" {
		start = "/usr/bin/python3 -I "
	}
	return strings.Join(append([]string{start + f.src.Path}, f.src.Args...), " ")
}

// refusal is why this runner file cannot get a Face ID now, nil when it can.
func (f *runnerFile) refusal() *runnerRefusal {
	no := func(code, reason string) *runnerRefusal {
		return &runnerRefusal{http.StatusForbidden, reason, map[string]any{"refused": code}}
	}
	if !f.blk.Policy.OK {
		code := f.blk.Policy.Code
		if code == "" {
			code = "runner-files-policy"
		}
		return no(code, "tower does not allow this runner file: "+oneLineGo(code, 80))
	}
	if f.blk.File != "ok" {
		code := f.blk.File
		if code == "" {
			code = "runner-file-changed"
		}
		return no(code, "the files on disk are not the signed ones: "+oneLineGo(code, 80))
	}
	if f.blk.LookFirst != nil && *f.blk.LookFirst {
		return no("look-first", "the last start did not end well and a second run is not known to be safe: look first")
	}
	if m := f.missing(); len(m) > 0 {
		return no("runner-file-incomplete", "verify does not give: "+strings.Join(m, ", "))
	}
	if f.src.Host != f.blk.Here {
		return no("runner-files-host", "the ask is for another machine")
	}
	if *f.blk.NeedsArm != (f.blk.Mode == "vault") || f.blk.Line != f.line() || f.src.SHA256 != f.listSum() {
		return no("runner-file-contradiction", "verify contradicts itself about the command, the checksum or the Vault login")
	}
	return nil
}

// modeMoved is the refusal when the setting is no longer the approval the sheet showed. It comes
// before the arm checks: those would talk about a Vault login the operator never saw.
func (f *runnerFile) modeMoved(shown string) *runnerRefusal {
	if f == nil || f.refusal() != nil || shown == "" || shown == f.blk.Mode {
		return nil
	}
	return &runnerRefusal{http.StatusConflict, "the setting for runner files changed since the sheet loaded: look again",
		map[string]any{"refused": "runner-files-mode-changed", "stale": true}}
}

func (f *runnerFile) listed(name string) *runnerListed {
	for i := range f.src.Files {
		if f.src.Files[i].Name == name {
			return &f.src.Files[i]
		}
	}
	return nil
}

// GET /api/rc/tower/runner/text — see the file comment. Gated by authAct.
func (s *server) handleRunnerText(w http.ResponseWriter, r *http.Request) {
	entry := map[string]any{"action": "runner/text", "allowed": false, "login": tsLogin(r)}
	refuse := s.runnerRefuser(w, entry)
	w.Header().Set("Cache-Control", "no-store")
	dt, why := s.runnerActor(r)
	entry["device"] = dt.Name
	q := r.URL.Query()
	ask, rev, name := q.Get("ask"), q.Get("rev"), q.Get("name")
	entry["ask"], entry["rev"], entry["name"] = oneLineGo(ask, 80), oneLineGo(rev, 20), oneLineGo(name, 80)
	if !runnerIDOK(ask, 200) || !armRevRe.MatchString(rev) || !runnerNameRe.MatchString(name) {
		refuse(http.StatusBadRequest, "need ask, rev (16 hex) and the plain name of a listed file", nil)
		return
	}
	if why != "" {
		refuse(http.StatusForbidden, why, nil)
		return
	}
	v, err := s.runVerify(ask, dt.ID)
	if err != nil {
		refuse(http.StatusBadGateway, err.Error(), nil)
		return
	}
	seqRev, sig := v.seqRevSig()
	f, _ := v.runnerFile()
	switch {
	case v.Status != "open":
		refuse(http.StatusNotFound, "ask is no longer open", map[string]any{"refused": "not-open"})
		return
	case f == nil:
		refuse(http.StatusNotFound, "not a runner file", map[string]any{"refused": "not-a-runner"})
		return
	case sig != "ok":
		refuse(http.StatusForbidden, "the signature is "+sig, map[string]any{"refused": "sig-" + sig})
		return
	case seqRev != rev:
		refuse(http.StatusConflict, "signed again since the sheet loaded: reload", map[string]any{"refused": "seq-rev-changed", "stale": true})
		return
	}
	it := f.listed(name)
	if it == nil {
		refuse(http.StatusNotFound, "this name is not in the signed list", map[string]any{"refused": "no-such-file"})
		return
	}
	entry["sha8"] = it.SHA256[:min(8, len(it.SHA256))]
	res := s.runnerExec("show", "--ask", ask, "--expect-rev", rev, "--name", name)
	if res.rc != 0 {
		res.fail(refuse, "show", "")
		return
	}
	text, err := base64.StdEncoding.DecodeString(res.str("b64"))
	sum := sha256.Sum256(text)
	if err != nil || int64(len(text)) != it.Size || hex.EncodeToString(sum[:]) != it.SHA256 {
		refuse(http.StatusConflict, "the file is not the signed one", map[string]any{"refused": "runner-file-changed"})
		return
	}
	if !utf8.Valid(text) || bytes.IndexByte(text, 0) >= 0 {
		refuse(http.StatusUnsupportedMediaType, "the file matches its checksum but is not text", map[string]any{"refused": "runner-file-not-text"})
		return
	}
	entry["allowed"] = true
	s.towerLog(entry)
	writeJSON(w, http.StatusOK, map[string]any{"name": it.Name, "sha256": it.SHA256, "size": it.Size, "text": string(text)})
}
