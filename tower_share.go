package main

// Files and texts that an ask hands the operator to pass on to somebody else, and pages it names that
// the document viewer may not read. Tower lists them in the ask, each file with its full path, size and
// sha256:
//
//	"share": [{"file": "/abs/path.pdf", "sha256": "…", "size": 1234, "label": "…"}, {"text": "…", "label": "…"}]
//
//	GET  /api/rc/tower/card          carries the list (shareView), with why one cannot be opened
//	POST /api/rc/tower/share/open    {ask, index, sha256} -> a 2-minute link to that one file
//	GET  /api/rc/tower/share/raw/…   the listed bytes as a download, or the viewer with ?view=1
//
// The phone names an ask, a place in its list and the checksum it was shown; never a path. The file is
// read whole at that moment and what was read is what is hashed and sent, so it is exactly the listed
// file or nothing. Being listed lifts the document viewer's roots and its words in file names ("token",
// "secret"); it does not lift shareDenied: keys, databases, hidden folders, links. Every session on this
// machine can write tower's list, so the list alone proves "unchanged since it was listed", no more.

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"path"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	shareMax      = 8     // entries of one ask; what comes after is not offered
	shareTextMax  = 16000 // bytes of one text
	shareLabelMax = 80
)

// shareView is one entry of the list as the card shows it.
type shareView struct {
	Name   string `json:"name,omitempty"`
	Path   string `json:"path,omitempty"`
	Label  string `json:"label,omitempty"`
	Kind   string `json:"kind"` // as in sentFileTypes, or "words" for a text
	Size   int64  `json:"size,omitempty"`
	SHA256 string `json:"sha256,omitempty"`
	Text   string `json:"text,omitempty"`
	Why    string `json:"why,omitempty"` // why it cannot be passed on
}

// Besides sentFileTypes: files that open as plain text. All others can be shared, not opened.
var shareTextExts = map[string]bool{".sh": true, ".bash": true, ".py": true, ".js": true, ".mjs": true, ".ts": true, ".go": true,
	".css": true, ".sql": true, ".log": true, ".conf": true, ".cfg": true, ".ini": true, ".toml": true, ".xml": true, ".diff": true,
	".patch": true, ".service": true, ".markdown": true, ".ics": true}

func shareTypeOf(name string) sentFileType {
	if t, ok := sentTypeOf(name); ok {
		return t
	}
	if shareTextExts[strings.ToLower(filepath.Ext(name))] {
		return sentFileType{"text", "text/plain; charset=utf-8"}
	}
	return sentFileType{"download", "application/octet-stream"}
}

// What no list can offer, whatever it says.
var (
	shareDenyDirs  = []string{"secret", "secrets"}
	shareDenyGlobs = []string{".*", "*.key", "*.pem", "*.p12", "*.pfx", "*.jks", "*.age", "*.sops*", "*.gpg", "*.kdbx", "*.ppk", "id_*",
		"*.db", "*.sqlite*", "state.db*", "kubeconfig*", "*.kube*", "authorized_keys*", "known_hosts*", "*.ovpn"}
	shareHiddenOK = map[string]bool{".worktrees": true, ".claude/worktrees": true} // checkouts of sessions
)

// shareDenied is the part of the policy that needs no disk; "" = may be looked at.
func shareDenied(home, p string) string {
	if !filepath.IsAbs(p) || filepath.Clean(p) != p || strings.ContainsFunc(p, unicode.IsControl) {
		return "not a full, plain path"
	}
	home = filepath.Clean(home)
	base := ""
	for _, b := range []string{home, "/tmp"} {
		if b != "/" && filepath.IsAbs(b) && p != b && within(b, p) {
			base = b
		}
	}
	if base == "" {
		return "outside the home folder and /tmp"
	}
	parts := strings.Split(mustRel(base, p), "/")
	for i, c := range parts {
		last := i == len(parts)-1
		if !last && strings.HasPrefix(c, ".") && !shareHiddenOK[c] && !(i+2 < len(parts) && shareHiddenOK[c+"/"+parts[i+1]]) {
			return "in a hidden folder (" + c + ")"
		}
		fc := fold(c)
		for _, d := range shareDenyDirs {
			if !last && fc == fold(d) {
				return "in a folder for secrets"
			}
		}
		if last {
			for _, g := range shareDenyGlobs {
				if ok, _ := path.Match(fold(g), fc); ok {
					return "a file of this name is never passed on (" + g + ")"
				}
			}
		}
	}
	return ""
}

const shareChanged = "the file changed since tower listed it"

// shareOpen opens the listed file and checks everything but its checksum.
func shareOpen(home string, v shareView) (io.ReadCloser, time.Time, *docError) {
	none := time.Time{}
	if why := shareDenied(home, v.Path); why != "" {
		return nil, none, docErr(403, why)
	}
	f, err := openDocFile(v.Path)
	if err != nil {
		return nil, none, docErr(404, "the file is not there, or it is a link")
	}
	fail := func(status int, why string) (io.ReadCloser, time.Time, *docError) {
		f.Close()
		return nil, none, docErr(status, why)
	}
	// The kernel's own name for what was opened: a link anywhere on the way gives another one.
	if real, err := fdPath(f); err != nil || real != v.Path {
		return fail(403, "a link stands on the way to the file")
	}
	fi, err := f.Stat()
	if err != nil || !fi.Mode().IsRegular() {
		return fail(404, "not a plain file")
	}
	if st, ok := fi.Sys().(*syscall.Stat_t); ok && uint64(st.Nlink) > 1 {
		return fail(403, "the file has a second name (hard link)")
	}
	if fi.Size() > sentFileMaxBytes {
		return fail(413, "larger than 30 MiB")
	}
	if fi.Size() != v.Size {
		return fail(409, shareChanged)
	}
	return f, fi.ModTime(), nil
}

// readShare is the whole file, when it still is the listed one.
func readShare(home string, v shareView) ([]byte, time.Time, *docError) {
	f, mod, de := shareOpen(home, v)
	if de != nil {
		return nil, mod, de
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, sentFileMaxBytes+1))
	if err != nil {
		return nil, mod, docErr(404, "not readable")
	}
	if sum := sha256.Sum256(b); hex.EncodeToString(sum[:]) != v.SHA256 {
		return nil, mod, docErr(409, shareChanged)
	}
	return b, mod, nil
}

// askShares reads the list of an ask. An entry that is not in order keeps its place, with the reason.
func askShares(ask map[string]any) []shareView {
	list, _ := ask["share"].([]any)
	var out []shareView
	for _, it := range list {
		if len(out) == shareMax {
			break
		}
		m, _ := it.(map[string]any)
		str := func(k string) string { s, _ := m[k].(string); return s }
		v := shareView{Label: oneLineGo(str("label"), shareLabelMax)}
		if t := str("text"); t != "" {
			v.Kind, v.Text = "words", t
			if str("file") != "" || len(t) > shareTextMax {
				v.Text, v.Why = "", "tower's list is not in order here"
			}
			out = append(out, v)
			continue
		}
		size, _ := m["size"].(float64)
		v.Path, v.SHA256, v.Size = str("file"), str("sha256"), int64(size)
		v.Name = filepath.Base(v.Path)
		v.Kind = shareTypeOf(v.Name).kind
		if v.Path == "" || !runSHARe.MatchString(v.SHA256) || size < 1 || size != float64(v.Size) {
			v.Why = "tower's list is not in order here"
		}
		out = append(out, v)
	}
	return out
}

// cardShares is askShares with what a look at the disk says now. The open call decides by itself.
func (s *server) cardShares(ask map[string]any) []shareView {
	list := askShares(ask)
	for i := range list {
		if v := &list[i]; v.Why == "" && v.Kind != "words" {
			f, _, de := shareOpen(s.cfg.homeDir, *v)
			if de != nil {
				v.Why = de.msg
				continue
			}
			f.Close()
		}
	}
	return list
}

// sharePages gives a page that the document viewer refuses the listed file of that very path.
func (s *server) sharePages(pages []cardPage, shares []shareView) {
	for i := range pages {
		p := &pages[i]
		if p.SHA256 != "" {
			continue
		}
		full := expandHome(p.Path, s.cfg.homeDir)
		if !filepath.IsAbs(full) {
			full = filepath.Join(s.cfg.towerRootDir(), full)
		}
		for k, v := range shares {
			if v.Why == "" && v.Path != "" && v.Path == filepath.Clean(full) {
				p.Share, p.SHA256, p.Size, p.Why = k+1, v.SHA256, v.Size, ""
				break
			}
		}
	}
}

// listedShare finds the file the phone was shown: same ask, same place, same checksum, still open.
func (s *server) listedShare(ask string, index int, sha string) (shareView, *docError) {
	a, ok := s.tower.ask(ask)
	if !ok {
		return shareView{}, docErr(404, "this ask is closed")
	}
	list := askShares(a)
	if index < 0 || index >= len(list) || list[index].Path == "" || list[index].SHA256 != sha {
		return shareView{}, docErr(409, "tower's list changed since this card was drawn: open the ask again")
	}
	if v := list[index]; v.Why != "" {
		return shareView{}, docErr(403, v.Why)
	}
	return list[index], nil
}

// POST /api/rc/tower/share/open. Gated by authAct, as the card itself.
func (s *server) handleShareOpen(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Ask    string `json:"ask"`
		Index  *int   `json:"index"`
		SHA256 string `json:"sha256"`
	}
	dt, _ := s.tokens.find(bearerHeaderOnly(r))
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&req) != nil || req.Ask == "" || req.Index == nil || !runSHARe.MatchString(req.SHA256) {
		httpError(w, http.StatusBadRequest, "need ask, index and sha256")
		return
	}
	v, de := s.listedShare(req.Ask, *req.Index, req.SHA256)
	if de == nil {
		_, _, de = readShare(s.cfg.homeDir, v)
	}
	entry := map[string]any{"action": "share/open", "allowed": de == nil, "ask": req.Ask, "index": *req.Index, "path": v.Path, "device": dt.Name, "login": tsLogin(r)}
	if de != nil {
		entry["status"], entry["reason"] = de.status, de.msg
		s.docLog(entry)
		httpError(w, de.status, de.msg)
		return
	}
	raw, err := s.sentTickets.issue(sentTicket{device: dt.ID, ask: req.Ask, index: *req.Index, sha: v.SHA256})
	if err != nil {
		httpError(w, http.StatusInternalServerError, "ticket")
		return
	}
	entry["status"], entry["bytes"] = http.StatusOK, v.Size
	s.docLog(entry)
	t := shareTypeOf(v.Name)
	w.Header().Set("Cache-Control", "no-store")
	_ = writeJSON(w, http.StatusOK, map[string]any{"url": shareRawPath + raw + "/" + urlPathEscape(v.Name), "kind": t.kind, "type": t.ctype, "name": v.Name, "size": v.Size})
}

const shareRawPath = "/api/rc/tower/share/raw/"

// GET /api/rc/tower/share/raw/{ticket}/{name}: the bytes, checked again. As for a sent file the link is
// the only credential, and the request must come through the proxy as the operator.
func (s *server) handleShareRaw(w http.ResponseWriter, r *http.Request) {
	t, ok := s.sentTicketOK(w, r)
	if !ok {
		return
	}
	if t.ask == "" || s.tower == nil {
		httpError(w, http.StatusGone, "link expired: open the file again from its ask")
		return
	}
	v, de := s.listedShare(t.ask, t.index, t.sha)
	var b []byte
	var mod time.Time
	if de == nil {
		b, mod, de = readShare(s.cfg.homeDir, v)
	}
	if de != nil {
		httpError(w, de.status, de.msg)
		return
	}
	typ := shareTypeOf(v.Name)
	// Only Open may use the viewer, which adds a script to HTML.
	if r.URL.RawQuery != "view=1" || (typ.kind == "text" && !utf8.Valid(b)) {
		typ = sentFileType{"download", "application/octet-stream"}
	}
	serveSent(w, r, typ, v.Name, mod, bytes.NewReader(b))
}
