package main

// Files a Claude session sent to the user with its SendUserFile tool
// (docs/design/sent-files.md).
//
// Detection: every SendUserFile call that has a result becomes a "file" card in
// the thread (merged into /api/rc/history) and, when it appears while
// deck-remote watches, an inbox entry of kind "file". A card shows whether or
// not the file can be opened.
//
// Open: the client never names a path. It sends {session, card, index}; the
// server finds that card in the session's own transcript (a tool_use block
// named SendUserFile on an assistant line, paired with its tool_result) and
// takes the path from there. The path then passes the doc viewer's policy
// (roots, fold()ed denylist, symlink resolution, O_NOFOLLOW_ANY open, kernel
// path re-check, single-link regular file) with a sent-file extension table
// (same extension as sent), a 30 MiB cap and the recorded size of the bytes
// that were sent (sha256 too when recorded; Claude Code 2.1.x does not record
// it). The bytes are fetched through a short-lived ticket URL
// (an iframe cannot send the bearer header), minted behind authDoc.
//
// Rendering: every served response carries its own Content-Security-Policy.
// HTML runs with `sandbox allow-scripts` (an opaque origin: no deck-remote
// storage, cookies or same-origin API reachable even when opened top-level),
// connect-src 'none', inline script/style and data:/blob: media only. That is
// not a network block: the page can still navigate its own frame anywhere and
// so send out what it has, its own content (docs/design/sent-files.md).

import (
	"bufio"
	"bytes"
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"maps"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"
)

const (
	sentFileMaxBytes = 30 << 20 // serve cap (Claude's own upload limit is 30 MiB too)
	sentTicketTTL    = 2 * time.Minute
	sentScanKeep     = 256 // transcripts whose sent-file scan state is cached (LRU)
	sentChainMax     = 200 // earlier transcripts looked at, for one card or for the thread
)

// sentFileType is the server-side table: the extension alone decides the
// content type and how the phone shows it. The transcript's media_type is
// never trusted.
type sentFileType struct {
	kind  string // html | image | pdf | text | video | audio | download
	ctype string
}

var sentFileTypes = map[string]sentFileType{
	".html": {"html", "text/html; charset=utf-8"},
	".htm":  {"html", "text/html; charset=utf-8"},
	".png":  {"image", "image/png"},
	".jpg":  {"image", "image/jpeg"},
	".jpeg": {"image", "image/jpeg"},
	".gif":  {"image", "image/gif"},
	".webp": {"image", "image/webp"},
	".pdf":  {"pdf", "application/pdf"},
	".md":   {"text", "text/plain; charset=utf-8"},
	".txt":  {"text", "text/plain; charset=utf-8"},
	".json": {"text", "text/plain; charset=utf-8"},
	".csv":  {"text", "text/plain; charset=utf-8"},
	".tsv":  {"text", "text/plain; charset=utf-8"},
	".yaml": {"text", "text/plain; charset=utf-8"},
	".yml":  {"text", "text/plain; charset=utf-8"},
	".svg":  {"download", "application/octet-stream"}, // script-capable: never rendered
	".zip":  {"download", "application/octet-stream"},
	".gz":   {"download", "application/octet-stream"},
	".tgz":  {"download", "application/octet-stream"},
	".xlsx": {"download", "application/octet-stream"},
	".docx": {"download", "application/octet-stream"},
	".pptx": {"download", "application/octet-stream"},
	".mp4":  {"video", "video/mp4"},
	".mov":  {"video", "video/quicktime"},
	".mp3":  {"audio", "audio/mpeg"},
	".m4a":  {"audio", "audio/mp4"},
	".wav":  {"audio", "audio/wav"},
}

func sentTypeOf(name string) (sentFileType, bool) {
	t, ok := sentFileTypes[strings.ToLower(filepath.Ext(name))]
	return t, ok
}

// ---- transcript scan ----

// sentFile is one file of a SendUserFile call. Path comes from the tool_use
// input; the rest from the matching result attachment.
type sentFile struct {
	Name      string `json:"name"`
	Path      string `json:"path"`
	Size      int64  `json:"size,omitempty"`
	Delivered bool   `json:"delivered"`
	Partial   bool   `json:"partial,omitempty"`
	Reason    string `json:"reason,omitempty"` // why it was not delivered
	// Server policy (static: extension, recorded size, lexical roots). The
	// open call re-checks everything on disk.
	Kind     string `json:"kind,omitempty"`
	Openable bool   `json:"openable"`
	Why      string `json:"why,omitempty"` // why it cannot be opened
	// What was sent, to refuse a file changed since; never sent to the client.
	sha       string
	validated bool
}

// sentCard is one SendUserFile call; ID is its tool_use id.
type sentCard struct {
	ID      string     `json:"id"`
	Caption string     `json:"caption,omitempty"`
	Status  string     `json:"status,omitempty"`
	Host    string     `json:"host,omitempty"`
	Ts      int64      `json:"ts"`
	Files   []sentFile `json:"files"`
	// Error is the result text when the call failed as a whole.
	Error string `json:"error,omitempty"`
}

type sentUse struct {
	files   []string
	cwd     string // the assistant line's cwd: what a relative path is relative to
	caption string
	status  string
}

type sentScan struct {
	mu    sync.Mutex // held while reading; the map lock is not
	used  time.Time
	size  int64
	mtime time.Time
	off   int64
	uses  map[string]sentUse
	cards []sentCard
	prev  []string // ids of the conversations a /clear ended to start this one
}

var sentScans = struct {
	mu sync.Mutex
	m  map[string]*sentScan
}{m: map[string]*sentScan{}}

var (
	sufName     = []byte(`"SendUserFile"`)
	sufDerived  = []byte(`"derived-from"`)
	sufResultA  = []byte(`"toolUseResult"`)
	sufResultB  = []byte(`"tool_use_id"`)
	sufAssistA  = []byte(`"type":"assistant"`)
	sufAssistB  = []byte(`"type": "assistant"`)
	sufUserA    = []byte(`"type":"user"`)
	sufUserB    = []byte(`"type": "user"`)
	sentScanMax = int64(1 << 30)
)

// scanSentFiles returns the SendUserFile cards of a Claude transcript, oldest
// first. The scan is incremental (a live transcript only appends) and decodes
// only lines that can matter, so it stays cheap on a 100 MB transcript.
func scanSentFiles(path string) ([]sentCard, error) {
	cards, _, err := scanSentChain(path)
	return cards, err
}

// scanSentChain is scanSentFiles plus the ids of the conversations that this one
// continues after a /clear.
func scanSentChain(path string) ([]sentCard, []string, error) {
	fi, err := os.Stat(path)
	if err != nil {
		return nil, nil, err
	}
	sentScans.mu.Lock()
	st := sentScans.m[path]
	if st == nil {
		if len(sentScans.m) >= sentScanKeep { // evict the least recently used one
			var old string
			var at time.Time
			for k, v := range sentScans.m {
				if old == "" || v.used.Before(at) {
					old, at = k, v.used
				}
			}
			delete(sentScans.m, old)
		}
		st = &sentScan{uses: map[string]sentUse{}}
		sentScans.m[path] = st
	}
	st.used = time.Now()
	sentScans.mu.Unlock()

	st.mu.Lock()
	defer st.mu.Unlock()
	if st.size == fi.Size() && st.mtime.Equal(fi.ModTime()) && st.off > 0 {
		return append([]sentCard(nil), st.cards...), slices.Clone(st.prev), nil
	}
	if fi.Size() < st.off { // rewritten: start over
		st.off, st.uses, st.cards, st.prev = 0, map[string]sentUse{}, nil, nil
	}
	if err := st.advance(path); err != nil {
		return nil, nil, err
	}
	st.size, st.mtime = fi.Size(), fi.ModTime()
	return append([]sentCard(nil), st.cards...), slices.Clone(st.prev), nil
}

// advance reads complete lines from st.off on; a trailing partial line is left
// for the next call, so a tool_use and its result may arrive in different calls
// (st.uses carries the pending ids across).
func (st *sentScan) advance(path string) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	if _, err := f.Seek(st.off, io.SeekStart); err != nil {
		return err
	}
	rd := bufio.NewReaderSize(f, 1<<20)
	for st.off < sentScanMax {
		line, err := rd.ReadBytes('\n')
		if len(line) == 0 || line[len(line)-1] != '\n' {
			break // EOF or a partial line still being written
		}
		st.off += int64(len(line))
		if bytes.Contains(line, sufDerived) {
			st.derivedLine(line, strings.TrimSuffix(filepath.Base(path), ".jsonl"))
		}
		st.line(bytes.TrimSpace(line))
		if err != nil {
			break
		}
	}
	return nil
}

func (st *sentScan) line(line []byte) {
	isAssist := bytes.Contains(line, sufAssistA) || bytes.Contains(line, sufAssistB)
	if isAssist && bytes.Contains(line, sufName) {
		st.useLine(line)
		return
	}
	if len(st.uses) > 0 && (bytes.Contains(line, sufUserA) || bytes.Contains(line, sufUserB)) &&
		bytes.Contains(line, sufResultB) {
		st.resultLine(line)
	}
}

// derivedLine records which conversations a /clear ended to start this one, as
// Claude Code writes it near the top of the new transcript:
//
//	{"type":"derived-from","sessionId":"<this one>","sessions":[{"type":"claude_code_session","id":"<earlier>","via":"clear"}]}
//
// Two clears in a row put both ids in one line. Only "clear" stays within the
// session: a fork, a resume or a subprocess can come from another one.
func (st *sentScan) derivedLine(line []byte, self string) {
	var l struct {
		Type      string `json:"type"`
		SessionID string `json:"sessionId"`
		Sessions  []struct {
			Type string `json:"type"`
			ID   string `json:"id"`
			Via  string `json:"via"`
		} `json:"sessions"`
	}
	if json.Unmarshal(line, &l) != nil || l.Type != "derived-from" || l.SessionID != self {
		return
	}
	for _, p := range l.Sessions {
		if p.Type == "claude_code_session" && p.Via == "clear" && childNativeID.MatchString(p.ID) &&
			p.ID != self && !slices.Contains(st.prev, p.ID) {
			st.prev = append(st.prev, p.ID)
		}
	}
}

// useLine records every SendUserFile tool_use block of an assistant line. Only
// a real block counts: a mention in prose, an api-request-blob copy or another
// line type never yields a path.
func (st *sentScan) useLine(line []byte) {
	var l struct {
		Type    string `json:"type"`
		Cwd     string `json:"cwd"`
		Message struct {
			Role    string `json:"role"`
			Content []struct {
				Type  string `json:"type"`
				ID    string `json:"id"`
				Name  string `json:"name"`
				Input struct {
					Files   []string `json:"files"`
					Caption string   `json:"caption"`
					Status  string   `json:"status"`
				} `json:"input"`
			} `json:"content"`
		} `json:"message"`
	}
	if json.Unmarshal(line, &l) != nil || l.Type != "assistant" || l.Message.Role != "assistant" {
		return
	}
	for _, b := range l.Message.Content {
		if b.Type != "tool_use" || b.Name != "SendUserFile" || b.ID == "" || len(b.Input.Files) == 0 {
			continue
		}
		st.uses[b.ID] = sentUse{files: b.Input.Files, cwd: l.Cwd, caption: b.Input.Caption, status: b.Input.Status}
	}
}

type sentAttachment struct {
	Path            string `json:"path"`
	Size            int64  `json:"size"`
	PathValidated   bool   `json:"pathValidated"`
	UploadError     string `json:"upload_error"`
	UploadErrorCode string `json:"upload_error_code"`
	// PartialError: the file reached only some viewers. Its shape is not
	// confirmed (seen only in the 2.1.345 binary), so it is decoded leniently.
	PartialError json.RawMessage `json:"partial_error"`
	SHA256       string          `json:"content_sha256"`
}

// ownError returns the failure reason and whether it describes partial delivery.
func (a sentAttachment) ownError() (string, bool) {
	switch {
	case a.UploadError != "":
		return a.UploadError, false
	case a.UploadErrorCode != "":
		return a.UploadErrorCode, false
	}
	if why, ok := partialError(a.PartialError); ok {
		if why == "" {
			return "partly delivered", true
		}
		return "partly delivered: " + why, true
	}
	return "", false
}

// partialError reports whether raw holds an error (absent, null, false and ""
// do not) and its text when it has one: a string, or an object's message/error.
func partialError(raw json.RawMessage) (string, bool) {
	var v any
	if len(raw) == 0 || json.Unmarshal(raw, &v) != nil {
		return "", false
	}
	switch x := v.(type) {
	case nil:
		return "", false
	case bool:
		return "", x
	case string:
		return firstLine(x), strings.TrimSpace(x) != ""
	case map[string]any:
		for _, k := range []string{"message", "error"} {
			if s, ok := x[k].(string); ok && strings.TrimSpace(s) != "" {
				return firstLine(s), true
			}
		}
	}
	return "", true
}

type sentMatch struct {
	raw        string
	input      string // input joined to cwd when known
	first      *sentAttachment
	attachment *sentAttachment
}

// Consume matches in order. Keep the first match as a veto: a later
// attachment can supply its own metadata but cannot undo an earlier failure.
func matchSentAttachments(use sentUse, attachments []sentAttachment) []sentMatch {
	matches := make([]sentMatch, len(use.files))
	used := make([]bool, len(attachments))
	for i, p := range use.files {
		m := &matches[i]
		m.raw, m.input = p, p
		if p != "" && use.cwd != "" && !filepath.IsAbs(p) {
			m.input = filepath.Join(use.cwd, p)
		}
		for j := range attachments {
			a := &attachments[j]
			if !sentPathMatch(p, use.cwd, a.Path) {
				continue
			}
			if m.first == nil {
				m.first = a
			}
			if !used[j] {
				m.attachment = a
				used[j] = true
				break
			}
		}
	}
	return matches
}

func (st *sentScan) resultLine(line []byte) {
	var l struct {
		Type      string `json:"type"`
		Timestamp string `json:"timestamp"`
		Message   struct {
			Content []struct {
				Type      string          `json:"type"`
				ToolUseID string          `json:"tool_use_id"`
				IsError   bool            `json:"is_error"`
				Content   json.RawMessage `json:"content"`
			} `json:"content"`
		} `json:"message"`
		ToolUseResult json.RawMessage `json:"toolUseResult"`
	}
	if json.Unmarshal(line, &l) != nil || l.Type != "user" {
		return
	}
	var results int
	for _, b := range l.Message.Content {
		if b.Type == "tool_result" {
			results++
		}
	}
	for _, b := range l.Message.Content {
		u, ok := st.uses[b.ToolUseID]
		if b.Type != "tool_result" || !ok {
			continue
		}
		delete(st.uses, b.ToolUseID)
		text := toolResultText(b.Content)
		var res struct {
			Attachments []sentAttachment `json:"attachments"`
		}
		// toolUseResult belongs to the line, so it is only this call's when the
		// line carries a single result.
		if results == 1 {
			_ = json.Unmarshal(l.ToolUseResult, &res)
		}
		card := sentCard{ID: b.ToolUseID, Caption: u.caption, Status: u.status, Ts: tsUnix(l.Timestamp)}
		matches := matchSentAttachments(u, res.Attachments)
		header, failure, listed := sentResultFailures(text, matches, res.Attachments)
		if b.IsError {
			reason := firstLine(text)
			lower := strings.ToLower(reason)
			if reason == "" || strings.Contains(lower, "delivered to user") || strings.Contains(lower, "delivered to the user") {
				reason = "tool reported an error"
			}
			card.Error = cmp.Or(header, reason)
			failure = card.Error
		}
		for _, m := range matches {
			p := m.raw
			sf := sentFile{Name: filepath.Base(p), Path: p}
			if a := m.attachment; a != nil {
				// The attachment's path is the one Claude Code resolved and validated.
				sf.Path, sf.Name = a.Path, filepath.Base(a.Path)
				sf.Size, sf.sha, sf.validated = a.Size, strings.ToLower(a.SHA256), a.PathValidated
				sf.Reason, sf.Partial = a.ownError()
				if sf.Reason == "" && m.first != a {
					sf.Reason, sf.Partial = m.first.ownError()
				}
				sf.Reason = cmp.Or(sf.Reason, listed[a.Path], listed[m.input], listed[p], listed[m.first.Path], failure)
				sf.Delivered = sf.Reason == "" // Successful attachments need not include file_uuid.
			} else {
				sf.Reason = "not in the tool result"
				if failure != "" {
					sf.Reason = failure
				} else if len(res.Attachments) == 0 && sentTextDelivered(text, p, u.cwd) {
					sf.Delivered, sf.Reason = true, ""
				}
			}
			card.Files = append(card.Files, sf)
		}
		st.cards = append(st.cards, card)
	}
}

var (
	sentFailureCount = regexp.MustCompile(`(?i)^([0-9]+)[ \t]+files? could not be delivered\b`)
	sentSizeSuffix   = regexp.MustCompile(`^ ?\([0-9.]+ [[:alpha:]]+\)(:| →|$)`)
)

// Map each spelling to one resolved failure, or "" if it can only veto
// delivery. Only attachments bound to inputs can contribute own errors.
func sentFailurePaths(matches []sentMatch, attachments []sentAttachment) (map[string]string, map[string]bool) {
	paths := make(map[string]string)
	add := func(path, resolved string) {
		if prev, ok := paths[path]; ok && prev != resolved {
			resolved = ""
		}
		paths[path] = resolved
	}
	known := make(map[string]bool)
	for _, m := range matches {
		if m.input == "" {
			continue
		}
		if a := cmp.Or(m.attachment, m.first); a != nil {
			path := filepath.Clean(a.Path)
			if !filepath.IsAbs(a.Path) {
				path = filepath.Clean(m.input)
			}
			add(a.Path, path)
			add(m.input, path)
			if why, _ := a.ownError(); why != "" {
				known[path] = true
			}
		} else {
			// A listed input can explain a missing attachment.
			add(m.input, filepath.Clean(m.input))
		}
	}
	// Keep extra attachments as competing prefixes. A raw relative input
	// with a cwd can also veto, but cannot supply new count evidence.
	for _, a := range attachments {
		if _, ok := paths[a.Path]; !ok {
			paths[a.Path] = ""
		}
	}
	for _, m := range matches {
		if _, ok := paths[m.raw]; !ok {
			paths[m.raw] = ""
		}
	}
	return paths, known
}

// sentResultFailures returns the failure header, the reason to use for files
// without a specific failure, and the per-path reasons. Count a failed path
// just once, even when both the attachment and the text report it.
func sentResultFailures(text string, matches []sentMatch, attachments []sentAttachment) (header, fallback string, listed map[string]string) {
	const phrase = "could not be delivered"
	if !strings.Contains(strings.ToLower(text), phrase) {
		return "", "", nil
	}
	paths, known := sentFailurePaths(matches, attachments)
	hasOwn := len(known) > 0
	unfamiliar := make(map[string]bool)
	listed = make(map[string]string)
	count := 0
	var blockLines []string
	inBlock, indentedHeader := false, false
	for line := range strings.SplitSeq(text, "\n") {
		indented := strings.HasPrefix(line, "  ")
		isHeader := strings.Contains(strings.ToLower(line), phrase)
		if inBlock && indented {
			line = strings.TrimSuffix(line, "\r")
			blockLines = append(blockLines, line)
			// A line can itself contain the header phrase. Keep every
			// path veto, but only count entries in a clear list.
			path, strict := listedFailure(line, paths, header, listed)
			if path != "" && !indentedHeader && !isHeader {
				if strict {
					known[path] = true
				} else {
					unfamiliar[path] = true
				}
			}
		}
		if !isHeader {
			inBlock = inBlock && indented
			continue
		}
		inBlock, indentedHeader = true, indented
		lineText := strings.TrimSpace(line)
		if header == "" {
			header = firstLine(lineText)
		}
		m := sentFailureCount.FindStringSubmatch(lineText)
		if m == nil {
			fallback = header
			continue
		}
		n, err := strconv.Atoi(m[1])
		if err != nil || n > len(matches)-count {
			fallback = header
			continue
		}
		count += n
	}
	// With no own errors retain the whole-call veto, even if the list
	// looks complete. A shortfall also vetoes every unexplained success.
	needExtra := count > len(known)
	maps.Copy(known, unfamiliar)
	if !hasOwn || count > len(known) {
		fallback = header
	} else if needExtra && fallback == "" {
		vetoSentAliases(matches, attachments, blockLines, header, listed)
	}
	return header, fallback, listed
}

// Only distinct siblings benefit from unfamiliar suffixes. An empty path
// or a possible alias of any listed or errored file stays failed.
func vetoSentAliases(matches []sentMatch, attachments []sentAttachment, blockLines []string, header string, listed map[string]string) {
	listed[""] = header
	failed := maps.Clone(listed)
	for _, a := range attachments {
		if why, _ := a.ownError(); why != "" {
			failed[a.Path] = why
		}
	}
	for _, m := range matches {
		if listed[m.input] != "" {
			continue
		}
		// The tool may print a different directory or indent a path more
		// deeply. A basename can veto delivery but cannot explain a count.
		name := filepath.Base(m.input)
		var attached string
		if m.attachment != nil {
			attached = filepath.Base(m.attachment.Path)
		}
		if sentBlockNames(blockLines, name) || (attached != name && sentBlockNames(blockLines, attached)) {
			listed[m.input] = header
			continue
		}
		for p := range failed {
			if sentPathMatch(m.input, "", p) || sentPathMatch(p, "", m.input) {
				listed[m.input] = header
				break
			}
		}
	}
}

func sentBlockNames(lines []string, name string) bool {
	if name == "" || name == "." || name == "/" {
		return false
	}
	for _, line := range lines {
		for i := range line {
			if line[i] != '/' && line[i] != ' ' && line[i] != '\t' {
				continue
			}
			if sentVetoName(line[i+1:], name) {
				return true
			}
		}
	}
	return false
}

// Only the veto accepts case variants and wider separators. Folded names
// have the same number of runes but may differ in byte length.
func sentVetoName(s, name string) bool {
	for _, want := range name {
		got, size := utf8.DecodeRuneInString(s)
		if size == 0 || (got != want && !strings.EqualFold(string(got), string(want))) {
			return false
		}
		s = s[size:]
	}
	if s == "" {
		return true
	}
	c := s[0]
	return !('a' <= c && c <= 'z' || 'A' <= c && c <= 'Z' || '0' <= c && c <= '9' || c == '_' || c == '-')
}

func sentPathEnd(rest string) bool {
	return rest == "" || strings.IndexByte(" :(", rest[0]) >= 0
}

// One boundary match suffices regardless of size formatting. With competing
// prefixes, require a strict suffix to choose one and veto all the others.
func listedFailure(line string, paths map[string]string, header string, listed map[string]string) (string, bool) {
	var path, suffix, candidate, restCandidate string
	matches := 0
	for p := range paths {
		rest, ok := strings.CutPrefix(line, "  "+p)
		if p == "" || !ok || !sentPathEnd(rest) {
			continue
		}
		if listed[p] == "" {
			listed[p] = header
		}
		matches++
		candidate, restCandidate = p, rest
		if len(p) > len(path) && (rest == "" || strings.HasPrefix(rest, ":") || sentSizeSuffix.MatchString(rest)) {
			path, suffix = p, rest
		}
	}
	strict := path != ""
	if matches == 1 {
		path, suffix = candidate, restCandidate
	}
	if path != "" {
		before, why, _ := strings.Cut(suffix, ":")
		// A delivery arrow still vetoes the listed path in this block,
		// but supplies neither a failure count nor a reason such as a UUID.
		if strings.Contains(before, " →") {
			return "", false
		}
		listed[path] = cmp.Or(strings.TrimSpace(why), strings.TrimSpace(line), header)
	}
	return paths[path], strict
}

// Without attachments, a path prefix alone is insufficient evidence of delivery.
func sentTextDelivered(text, path, cwd string) bool {
	if path == "" || !strings.Contains(text, "delivered to user") || strings.Contains(text, "NOT") {
		return false
	}
	for line := range strings.SplitSeq(text, "\n") {
		prefix, rest, ok := strings.Cut(strings.TrimSpace(line), path)
		if !ok || !sentPathMatch(path, cwd, prefix+path) {
			continue
		}
		if rest == "" || strings.HasPrefix(rest, " →") || sentSizeSuffix.MatchString(rest) {
			return true
		}
	}
	return false
}

// sentPathMatch reports whether attachment path abs is the file the tool_use
// named as p. Claude Code records absolute paths in the result; the input may
// be relative to the session's cwd. Without a cwd a relative p only matches an
// attachment that ends in it at a path boundary.
func sentPathMatch(p, cwd, abs string) bool {
	if p == abs {
		return true
	}
	if abs == "" || !filepath.IsAbs(abs) || p == "" {
		return false
	}
	if filepath.IsAbs(p) {
		return filepath.Clean(p) == filepath.Clean(abs)
	}
	rel := filepath.Clean(p)
	if cwd != "" {
		return filepath.Join(cwd, rel) == filepath.Clean(abs)
	}
	return !strings.HasPrefix(rel, "..") && strings.HasSuffix(filepath.Clean(abs), string(filepath.Separator)+rel)
}

func toolResultText(raw json.RawMessage) string {
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s
	}
	var blocks []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if json.Unmarshal(raw, &blocks) == nil {
		var b strings.Builder
		for _, x := range blocks {
			if x.Type == "text" {
				b.WriteString(x.Text)
				b.WriteByte('\n')
			}
		}
		return b.String()
	}
	return ""
}

func firstLine(s string) string {
	s = strings.TrimSpace(s)
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		s = s[:i]
	}
	if r := []rune(s); len(r) > 300 {
		s = string(r[:300]) + "…"
	}
	return s
}

// ---- policy ----

// sentCfg is the doc viewer's root policy with --sent-file-roots added and the
// sent-file extension table instead of the doc extensions.
func (s *server) sentCfg() docCfg {
	roots := s.docRootList()
	for _, p := range strings.Split(s.cfg.sentFileRoots, ",") {
		p = expandHome(strings.TrimSpace(p), s.cfg.homeDir)
		if p == "" || !filepath.IsAbs(p) {
			continue
		}
		p = filepath.Clean(p)
		// The denylist is relative to the root; "/" or the home dir as a root
		// would expose ~/.ssh-adjacent names the denylist was never meant to carry alone.
		if p == "/" || p == filepath.Clean(s.cfg.homeDir) {
			continue
		}
		if real, err := filepath.EvalSymlinks(p); err == nil {
			roots = append(roots, docRoot{lex: p, real: real})
		}
	}
	exts := map[string]bool{}
	for e := range sentFileTypes {
		exts[e] = true
	}
	return docCfg{roots: roots, exts: exts}
}

func sentHost() string {
	h, _ := os.Hostname()
	h, _, _ = strings.Cut(h, ".")
	return h
}

// annotate fills the static open verdict of every file (no disk access beyond
// the roots, which docRootList already resolved).
func annotateSent(cards []sentCard, cfg docCfg, host string) []sentCard {
	out := make([]sentCard, len(cards))
	for i, c := range cards {
		c.Host = host
		c.Files = append([]sentFile(nil), c.Files...)
		for j := range c.Files {
			f := &c.Files[j]
			f.Openable, f.Why, f.Kind = false, "", ""
			t, ok := sentTypeOf(f.Path)
			switch {
			case !ok:
				f.Why = "this file type is not served"
			case f.Size > sentFileMaxBytes:
				f.Why = "larger than the 30 MiB serve cap"
			case f.Size <= 0:
				f.Why = "size unknown: cannot check it is the file that was sent"
			case !f.validated:
				f.Why = "Claude Code did not validate this path"
			default:
				f.Kind = t.kind
				if why := sentLexical(cfg, f.Path); why != "" {
					f.Why = why
				} else {
					f.Openable = true
				}
			}
		}
		out[i] = c
	}
	return out
}

func sentLexical(cfg docCfg, p string) string {
	if !filepath.IsAbs(p) {
		return "path is not absolute"
	}
	p = filepath.Clean(p)
	for _, r := range cfg.roots {
		for _, b := range []string{r.lex, r.real} {
			if within(b, p) {
				if why := docDenied(mustRel(b, p)); why != "" {
					return why
				}
				return ""
			}
		}
	}
	return "outside the allowed roots"
}

// openSent is the authority on disk. It resolves p under the sent-file policy
// (resolveDoc: lexical roots, denylist on both spellings, symlinks resolved and
// re-checked), opens it with O_NOFOLLOW_ANY, re-applies the policy to the
// kernel's spelling of the open fd, refuses anything but a single-link regular
// file within the cap, and compares size and sha256 with what was sent.
func openSent(cfg docCfg, home string, f sentFile) (*os.File, os.FileInfo, *docError) {
	fh, fi, de := openSentSized(cfg, home, f)
	if de != nil || f.sha == "" {
		return fh, fi, de
	}
	fail := func(d *docError) (*os.File, os.FileInfo, *docError) { fh.Close(); return nil, nil, d }
	h := sha256.New()
	if _, e := io.Copy(h, io.LimitReader(fh, sentFileMaxBytes+1)); e != nil {
		return fail(docErr(404, "not readable"))
	}
	if hex.EncodeToString(h.Sum(nil)) != f.sha {
		return fail(docErr(409, "the file changed on disk since it was sent"))
	}
	if _, e := fh.Seek(0, io.SeekStart); e != nil {
		return fail(docErr(404, "not readable"))
	}
	return fh, fi, nil
}

// openSentSized is openSent without the hash of the content, which is too much
// work for only drawing a card.
func openSentSized(cfg docCfg, home string, f sentFile) (*os.File, os.FileInfo, *docError) {
	real, root, de := resolveDoc(cfg, home, f.Path, "")
	if de != nil {
		if de.status == http.StatusUnsupportedMediaType {
			de = docErr(de.status, "this file type is not served")
		}
		return nil, nil, de
	}
	fh, e := openDocFile(real)
	if e != nil {
		return nil, nil, docErr(404, "not readable")
	}
	fail := func(d *docError) (*os.File, os.FileInfo, *docError) { fh.Close(); return nil, nil, d }
	canon, e := fdPath(fh)
	if e != nil {
		return fail(docErr(404, "not readable"))
	}
	if !within(root.real, canon) {
		return fail(docErr(403, "path resolves outside the allowed roots"))
	}
	if why := docDenied(mustRel(root.real, canon)); why != "" {
		return fail(docErr(403, why))
	}
	// The type is chosen from the path as sent; the file actually opened must
	// carry the same extension (x.html -> notes.txt would render text as HTML).
	if !cfg.extOK(canon) || !strings.EqualFold(filepath.Ext(canon), filepath.Ext(f.Path)) {
		return fail(docErr(415, "this file type is not served"))
	}
	fi, e := fh.Stat()
	if e != nil || !fi.Mode().IsRegular() {
		return fail(docErr(404, "not found"))
	}
	if st, ok := fi.Sys().(*syscall.Stat_t); ok && uint64(st.Nlink) > 1 {
		return fail(docErr(403, "hard-linked files cannot be read"))
	}
	if fi.Size() > sentFileMaxBytes {
		return fail(docErr(413, "larger than the 30 MiB serve cap"))
	}
	if f.Size <= 0 {
		return fail(docErr(409, "size unknown: cannot check it is the file that was sent"))
	}
	if fi.Size() != f.Size {
		return fail(docErr(409, "the file changed on disk since it was sent"))
	}
	return fh, fi, nil
}

const sentGone = "the file is no longer there: it was moved or deleted after it was sent"

// plainSentErr puts a bare "not found" in words for the operator.
func plainSentErr(de *docError) *docError {
	if de != nil && de.msg == "not found" {
		return docErr(de.status, sentGone)
	}
	return de
}

// sentLook is the disk look of one file; a test puts a slow disk here.
var sentLook = openSentSized

// checkSent looks at the disk for every file that still says it can be opened,
// so a card offers no button that the open call would refuse.
func (s *server) checkSent(cards []sentCard, cfg docCfg) []sentCard {
	for i := range cards {
		for j := range cards[i].Files {
			f := &cards[i].Files[j]
			if !f.Openable {
				continue
			}
			fh, _, de := sentLook(cfg, s.cfg.homeDir, *f)
			if de != nil {
				f.Openable, f.Why = false, plainSentErr(de).msg
				continue
			}
			fh.Close()
		}
	}
	return cards
}

// ---- session lookup ----

// sentTranscript is the transcript of a Claude session, "" when unknown.
func (s *server) sentTranscript(ctx context.Context, se sessionInfo) string {
	if se.Tool != "claude" {
		return ""
	}
	out, err := s.claudeReply(ctx, se)
	if err != nil {
		return ""
	}
	return findTranscript(out.ClaudeSessionID, se.Path)
}

// sentCards is the annotated card list of a session (nil when none). since is
// the time of the oldest message in sight: cards from before a /clear come along
// down to there, 0 = none. A disk that does not answer holds the thread up for
// sentRefreshWait at most: then the current cards go out unchecked. The open
// call checks everything by itself.
func (s *server) sentCards(ctx context.Context, se sessionInfo, since int64) []sentCard {
	tp := s.sentTranscript(ctx, se)
	if tp == "" {
		return nil
	}
	cur, prev, err := scanSentChain(tp)
	if err != nil {
		return nil
	}
	cfg := s.sentCfg()
	plain := annotateSent(cur, cfg, sentHost())
	if len(plain) == 0 && since == 0 {
		return nil
	}
	select {
	case sentChecks <- struct{}{}:
	default:
		return plain // every look is busy: do not wait behind them
	}
	done := make(chan []sentCard, 1)
	go func() {
		defer func() { <-sentChecks }()
		done <- s.sentChecked(se, tp, since, cfg, cur, prev)
	}()
	select {
	case cards := <-done:
		return cards
	case <-time.After(sentRefreshWait):
		return plain
	}
}

// sentChecks bounds the disk looks that outlive their caller: a dead network
// folder must not pile goroutines up without end.
var sentChecks = make(chan struct{}, 4)

// sentChecked is the card list once the disk answered: the cards from before a
// /clear first (oldest conversation first), then the current ones, no id twice.
// It writes only copies of its own, never what the caller still holds.
func (s *server) sentChecked(se sessionInfo, tp string, since int64, cfg docCfg, cur []sentCard, prev []string) []sentCard {
	var out []sentCard
	taken := map[string]bool{}
	take := func(cards []sentCard) {
		for _, c := range cards {
			if taken[c.ID] {
				continue
			}
			taken[c.ID] = true
			out = append(out, c)
		}
	}
	take(s.sentEarlier(se, tp, since, cfg, prev))
	take(annotateSent(cur, cfg, sentHost()))
	return s.checkSent(out, cfg)
}

// sentEarlier is what the conversations a /clear ended hold, oldest conversation
// first. One that ended before since has no card the thread shows, nor those before it.
func (s *server) sentEarlier(se sessionInfo, tp string, since int64, cfg docCfg, prev []string) []sentCard {
	if since <= 0 {
		return nil
	}
	host := sentHost()
	var lists [][]sentCard // each conversation's cards, newest conversation first
	seen := map[string]bool{}
	for looked := 0; len(prev) > 0 && looked < sentChainMax; looked++ {
		id := prev[0]
		prev = prev[1:]
		if seen[id] {
			continue
		}
		seen[id] = true
		p := findTranscript(id, se.Path)
		if p == "" {
			continue
		}
		if fi, err := os.Stat(p); err != nil || fi.ModTime().Unix() < since {
			continue
		}
		cards, older, err := scanSentChain(p)
		if err != nil {
			continue
		}
		prev = append(prev, older...)
		cards = slices.DeleteFunc(cards, func(c sentCard) bool { return c.Ts < since })
		if len(cards) > 0 {
			lists = append(lists, annotateSent(cards, cfg, host))
		}
	}
	var out []sentCard
	for i := len(lists) - 1; i >= 0; i-- {
		for _, c := range lists[i] {
			// The open call wants this session's own inbox entry for a card from before a /clear.
			if s.sentHome(se, tp, c.ID) == "" {
				c = *closedSent(c, sentNoEntry)
			}
			out = append(out, c)
		}
	}
	return out
}

// sentHome returns the transcript of session se that holds card: tp, its
// current one, or else an earlier one of the same session. After a /clear the
// session writes a new transcript, while the inbox still shows its older cards.
//
// An earlier transcript counts only for a card in this server's own inbox under
// this session's id. The entry names the transcript the watcher read it from;
// for an entry from before that was recorded, the /clear links lead back to it.
// Nothing here comes from the phone except the card's id. "" = not found.
func (s *server) sentHome(se sessionInfo, tp, card string) string {
	has := func(p string) (bool, []string) {
		cards, prev, err := scanSentChain(p)
		return err == nil && slices.ContainsFunc(cards, func(c sentCard) bool { return c.ID == card }), prev
	}
	found, prev := has(tp)
	if found {
		return tp
	}
	if s.push == nil {
		return ""
	}
	n, ok := s.push.sentEntry(se.ID, card)
	if !ok {
		return ""
	}
	if n.TranscriptID != "" {
		if !childNativeID.MatchString(n.TranscriptID) {
			return ""
		}
		if p := findTranscript(n.TranscriptID, se.Path); p != "" {
			if ok, _ := has(p); ok {
				return p
			}
		}
		return ""
	}
	seen := map[string]bool{}
	for looked := 0; len(prev) > 0 && looked < sentChainMax; looked++ {
		id := prev[0]
		prev = prev[1:]
		if seen[id] {
			continue
		}
		seen[id] = true
		p := findTranscript(id, se.Path)
		if p == "" {
			continue
		}
		// A transcript that ended before the card was sent cannot hold it, nor can those before it.
		if fi, err := os.Stat(p); err != nil || fi.ModTime().Unix() < n.File.Ts {
			continue
		}
		ok, older := has(p)
		if ok {
			return p
		}
		prev = append(prev, older...)
	}
	return ""
}

// sentEntry is the inbox entry that shows card of session.
func (pm *pushManager) sentEntry(session, card string) (notification, bool) {
	pm.mu.Lock()
	defer pm.mu.Unlock()
	for _, n := range pm.notifs {
		if n.Kind == "file" && n.SessionID == session && n.File != nil && n.File.ID == card {
			return n, true
		}
	}
	return notification{}, false
}

// Why a card's file cannot be fetched although it may still be there.
const (
	sentNoSession    = "its session is no longer in the list"
	sentNoTranscript = "the conversation it was sent in can no longer be read"
	sentNoEntry      = "it was sent before a /clear, and its inbox entry is no longer there"
)

// sentRefreshWait is how long the inbox waits for its file cards to be checked.
var sentRefreshWait = 2 * time.Second

// refreshSentSoon is refreshSent with a limit on the wait: the session list and a
// first look through long transcripts can take seconds just after a start. Then
// the inbox comes with the cards as they were stored; the check goes on, and the
// next read has its result. The open call checks everything by itself.
func (s *server) refreshSentSoon(ctx context.Context, list []cardWire) []cardWire {
	if !slices.ContainsFunc(list, func(w cardWire) bool { return w.File != nil }) || !s.sentRefresh.TryLock() {
		return list
	}
	done := make(chan []cardWire, 1)
	go func() {
		ctx, cancel := cliCtx(context.WithoutCancel(ctx), 30*time.Second)
		defer cancel()
		fresh := slices.Clone(list)
		func() {
			defer s.sentRefresh.Unlock() // before the answer goes out: the next read may check at once
			s.refreshSent(ctx, fresh)
		}()
		done <- fresh
	}()
	select {
	case fresh := <-done:
		return fresh
	case <-time.After(sentRefreshWait):
		return list
	}
}

// refreshSent replaces the file cards of inbox entries, which are as old as the
// push, by what the open call would do now.
func (s *server) refreshSent(ctx context.Context, list []cardWire) {
	ctx = withPaneMemory(ctx) // the inbox does not wait for a tmux slot
	sessions, err := s.listSessions(ctx)
	if err != nil {
		return // nothing is known: leave the cards as they are
	}
	cfg := s.sentCfg()
	current := map[string]string{}
	for i := range list {
		n := &list[i]
		if n.File == nil {
			continue
		}
		at := slices.IndexFunc(sessions, func(se sessionInfo) bool { return se.ID == n.SessionID })
		if at < 0 {
			n.File = closedSent(*n.File, sentNoSession)
			continue
		}
		se := sessions[at]
		tp, known := current[se.ID]
		if !known {
			tp = s.sentTranscript(ctx, se)
			current[se.ID] = tp
		}
		if tp == "" {
			n.File = closedSent(*n.File, sentNoTranscript)
			continue
		}
		cards, _ := scanSentFiles(s.sentHome(se, tp, n.File.ID))
		c := slices.IndexFunc(cards, func(c sentCard) bool { return c.ID == n.File.ID })
		if c < 0 {
			n.File = closedSent(*n.File, sentNoTranscript)
			continue
		}
		n.File = &s.checkSent(annotateSent(cards[c:c+1], cfg, sentHost()), cfg)[0]
	}
}

// closedSent is card without anything to open, and why.
func closedSent(card sentCard, why string) *sentCard {
	card.Files = slices.Clone(card.Files)
	for i := range card.Files {
		if f := &card.Files[i]; f.Openable {
			f.Openable, f.Why = false, why
		}
	}
	return &card
}

// mergeSentRows splices file rows into a history list by timestamp. When older
// history exists beyond msgs, cards older than its first row stay out (they
// would land at the wrong end of the window).
func mergeSentRows(msgs []histMsg, cards []sentCard, hasOlder bool) []histMsg {
	if len(cards) == 0 {
		return msgs
	}
	var floor int64
	if hasOlder && len(msgs) > 0 {
		floor = msgs[0].Ts
	}
	out := make([]histMsg, 0, len(msgs)+len(cards))
	out = append(out, msgs...)
	for _, c := range cards {
		if c.Ts < floor {
			continue
		}
		cc := c
		// Content: a readable fallback for a client that predates file rows.
		row := histMsg{Role: "file", Kind: "file", Ts: c.Ts, ID: "file:" + c.ID, File: &cc, Content: sentBody(c)}
		// After the last row at or before the card's time.
		i := len(out)
		for i > 0 && out[i-1].Ts > c.Ts {
			i--
		}
		out = append(out, histMsg{})
		copy(out[i+1:], out[i:])
		out[i] = row
	}
	return out
}

// ---- watcher ----

// watchSentFiles pushes a "file" inbox entry for every SendUserFile result that
// appears after deck-remote first saw the session (baseline: no push for old
// cards).
//
// The baseline is per transcript: until one resolves nothing is baselined, and
// when the session's transcript changes (a /clear, or the reply cache settling
// on the live id instead of the list's stale one) the new file's existing cards
// are marked seen without a push, so a restart or a switch cannot flood the inbox.
func (s *server) watchSentFiles(ctx context.Context, se sessionInfo, sw *sessWatch) {
	p := s.sentTranscript(ctx, se)
	if p == "" {
		return
	}
	cards, err := scanSentFiles(p)
	if err != nil {
		return
	}
	for _, c := range stepSentWatch(sw, p, annotateSent(cards, s.sentCfg(), sentHost())) {
		cc := c
		s.push.send(pushPayload{Title: se.Title, Body: sentBody(c), SessionID: se.ID, Kind: "file", File: &cc, wire: fileWireBody,
			transcript: strings.TrimSuffix(filepath.Base(p), ".jsonl")})
	}
}

// stepSentWatch returns the cards of transcript p to push now: none on the
// first sight of a transcript (baseline), then each card id once.
func stepSentWatch(sw *sessWatch, p string, cards []sentCard) []sentCard {
	if sw.sentSeen == nil {
		sw.sentSeen = map[string]bool{}
	}
	if sw.sentPath != p {
		sw.sentPath = p
		for _, c := range cards {
			sw.sentSeen[c.ID] = true
		}
		return nil
	}
	var out []sentCard
	for _, c := range cards {
		if !sw.sentSeen[c.ID] {
			sw.sentSeen[c.ID] = true
			out = append(out, c)
		}
	}
	return out
}

// fileWireBody is all a lock screen gets: names and captions stay in the inbox.
const fileWireBody = "Sent you a file — tap to open"

func sentBody(c sentCard) string {
	var parts []string
	for _, f := range c.Files {
		s := "📎 " + f.Name
		if f.Size > 0 {
			s += " (" + humanBytes(f.Size) + ")"
		}
		if !f.Delivered && f.Partial {
			s += " — " + f.Reason
		} else if !f.Delivered {
			s += " — not delivered"
			if f.Reason != "" {
				s += ": " + f.Reason
			}
		}
		parts = append(parts, s)
	}
	body := strings.Join(parts, "\n")
	if c.Caption != "" {
		body += "\n\n" + c.Caption
	}
	return body
}

func humanBytes(n int64) string {
	switch {
	case n >= 1<<20:
		return formatFloat(float64(n)/(1<<20)) + " MiB"
	case n >= 1<<10:
		return formatFloat(float64(n)/(1<<10)) + " KiB"
	}
	return formatFloat(float64(n)) + " B"
}

func formatFloat(f float64) string {
	b, _ := json.Marshal(float64(int64(f*10+0.5)) / 10)
	return string(b)
}

// ---- tickets ----

type sentTicket struct {
	device     string
	session    string
	card       string
	index      int
	transcript string
	ask, sha   string // a file of an ask instead (tower_share.go)
	exp        time.Time
}

type sentTicketStore struct {
	mu  sync.Mutex
	m   map[string]sentTicket // keyed by hashToken(ticket)
	now func() time.Time
}

func newSentTicketStore() *sentTicketStore {
	return &sentTicketStore{m: map[string]sentTicket{}, now: time.Now}
}

func (ts *sentTicketStore) issue(t sentTicket) (string, error) {
	raw, err := genSecret()
	if err != nil {
		return "", err
	}
	ts.mu.Lock()
	defer ts.mu.Unlock()
	now := ts.now()
	for k, x := range ts.m {
		if !now.Before(x.exp) {
			delete(ts.m, k)
		}
	}
	t.exp = now.Add(sentTicketTTL)
	ts.m[hashToken(raw)] = t
	return raw, nil
}

// lookup does not spend the ticket: a PDF viewer issues Range requests. The
// TTL bounds it, and it only ever reaches the one file it was minted for.
func (ts *sentTicketStore) lookup(raw string) (sentTicket, bool) {
	if raw == "" {
		return sentTicket{}, false
	}
	ts.mu.Lock()
	defer ts.mu.Unlock()
	t, ok := ts.m[hashToken(raw)]
	if !ok || !ts.now().Before(t.exp) {
		return sentTicket{}, false
	}
	return t, true
}

// findSentFile re-reads the transcript and returns the file at index of card.
func findSentFile(transcript, card string, index int) (sentFile, *docError) {
	cards, err := scanSentFiles(transcript)
	if err != nil {
		return sentFile{}, docErr(404, "transcript not readable")
	}
	for _, c := range cards {
		if c.ID != card {
			continue
		}
		if index < 0 || index >= len(c.Files) {
			return sentFile{}, docErr(404, "no such file in that send")
		}
		f := c.Files[index]
		if !f.validated {
			return sentFile{}, docErr(403, "Claude Code did not validate this path")
		}
		return f, nil
	}
	return sentFile{}, docErr(404, "no such SendUserFile call in this session")
}

var sentCardRE = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)

// POST /api/rc/sentfile/open {session, card, index} → {url, kind, type, name, size}.
// Behind authDoc (device token with doc/act, header-only bearer, operator via
// serve). The response URL carries a 2-minute ticket for that one file.
func (s *server) handleSentFileOpen(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Session string `json:"session"`
		Card    string `json:"card"`
		Index   int    `json:"index"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&body); err != nil {
		httpError(w, http.StatusBadRequest, "bad request")
		return
	}
	dt, _ := s.tokens.find(bearerHeaderOnly(r))
	logf := func(status int, path, reason string) {
		s.docLog(map[string]any{"action": "sentfile/open", "allowed": status == 200, "status": status, "session": body.Session,
			"card": body.Card, "index": body.Index, "path": path, "device": dt.Name, "login": tsLogin(r), "reason": reason})
	}
	if body.Session == "" || !sentCardRE.MatchString(body.Card) {
		logf(400, "", "bad session or card id")
		httpError(w, http.StatusBadRequest, "session and card required")
		return
	}
	ctx, cancel := cliCtx(withProfile(r.Context(), reqProfile(r)), 12*time.Second)
	defer cancel()
	se, err := s.findSession(ctx, body.Session)
	if err != nil {
		logf(404, "", "session not found")
		httpError(w, http.StatusNotFound, "session not found")
		return
	}
	tp := s.sentTranscript(ctx, se)
	if tp == "" {
		logf(404, "", "no transcript")
		httpError(w, http.StatusNotFound, "no transcript for this session")
		return
	}
	if home := s.sentHome(se, tp, body.Card); home != "" {
		tp = home
	}
	f, de := findSentFile(tp, body.Card, body.Index)
	if de != nil {
		logf(de.status, "", de.msg)
		httpError(w, de.status, de.msg)
		return
	}
	t, ok := sentTypeOf(f.Path)
	if !ok {
		logf(415, f.Path, "type not served")
		httpError(w, http.StatusUnsupportedMediaType, "this file type is not served")
		return
	}
	fh, fi, de := openSent(s.sentCfg(), s.cfg.homeDir, f)
	if de = plainSentErr(de); de != nil {
		logf(de.status, f.Path, de.msg)
		httpError(w, de.status, de.msg)
		return
	}
	fh.Close()
	raw, err := s.sentTickets.issue(sentTicket{device: dt.ID, session: se.ID, card: body.Card, index: body.Index, transcript: tp})
	if err != nil {
		httpError(w, http.StatusInternalServerError, "ticket")
		return
	}
	logf(200, f.Path, "")
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, map[string]any{
		"url":  "/api/rc/sentfile/raw/" + raw + "/" + urlPathEscape(f.Name),
		"kind": t.kind, "type": t.ctype, "name": f.Name, "size": fi.Size(),
	})
}

func urlPathEscape(name string) string {
	var b strings.Builder
	for _, c := range []byte(name) {
		if c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '.' || c == '-' || c == '_' {
			b.WriteByte(c)
		} else {
			b.WriteString("%" + strings.ToUpper(hex.EncodeToString([]byte{c})))
		}
	}
	return b.String()
}

// Per-kind response policy. Everything is sandboxed except PDF (browser PDF
// viewers refuse to run in a sandbox); a PDF is served with its fixed type and
// nosniff, so the bytes cannot be reinterpreted as a document with script.
const (
	sentCSPHTML = "sandbox allow-scripts allow-downloads; default-src 'none'; script-src 'unsafe-inline'; " +
		"style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; connect-src 'none'; " +
		"form-action 'none'; base-uri 'none'; frame-ancestors 'self'"
	sentCSPInert = "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; frame-ancestors 'self'"
	sentCSPPDF   = "default-src 'none'; frame-ancestors 'self'"
)

// GET /api/rc/sentfile/raw/{ticket}/{name}: the bytes. The ticket is the only
// credential (no bearer can ride an iframe src); with --tower-operator set the
// request must also come through serve as the operator, as for /api/rc/doc.
func (s *server) handleSentFileRaw(w http.ResponseWriter, r *http.Request) {
	t, ok := s.sentTicketOK(w, r)
	if !ok {
		return
	}
	f, de := findSentFile(t.transcript, t.card, t.index)
	if de != nil {
		httpError(w, de.status, de.msg)
		return
	}
	typ, ok := sentTypeOf(f.Path)
	if !ok {
		httpError(w, http.StatusUnsupportedMediaType, "this file type is not served")
		return
	}
	fh, fi, de := openSent(s.sentCfg(), s.cfg.homeDir, f)
	if de = plainSentErr(de); de != nil {
		httpError(w, de.status, de.msg)
		return
	}
	defer fh.Close()
	serveSent(w, r, typ, f.Name, fi.ModTime(), fh)
}

// sentTicketOK is the ticket of a raw request, when it may be used; else it has answered.
func (s *server) sentTicketOK(w http.ResponseWriter, r *http.Request) (sentTicket, bool) {
	t, ok := s.sentTickets.lookup(r.PathValue("ticket"))
	if ok {
		_, ok = s.tokens.byID(t.device) // a revoked device's links end with it
	}
	if !ok {
		httpError(w, http.StatusGone, "link expired: open the file again from its card")
		return sentTicket{}, false
	}
	if s.cfg.towerOperator != "" {
		if ok, why := viaServeProxy(r); !ok {
			httpError(w, http.StatusForbidden, why)
			return sentTicket{}, false
		}
		if !strings.EqualFold(tsLogin(r), s.cfg.towerOperator) {
			httpError(w, http.StatusForbidden, "Tailscale identity is not the operator")
			return sentTicket{}, false
		}
	}
	return t, true
}

// serveSent writes one checked file with the headers of its kind.
func serveSent(w http.ResponseWriter, r *http.Request, typ sentFileType, name string, mod time.Time, body io.ReadSeeker) {
	h := w.Header()
	h.Set("Content-Type", typ.ctype)
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Cache-Control", "no-store")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
	switch typ.kind {
	case "html":
		h.Set("Content-Security-Policy", sentCSPHTML)
		b, err := io.ReadAll(io.LimitReader(body, sentFileMaxBytes+1))
		if err != nil {
			httpError(w, http.StatusNotFound, "not readable")
			return
		}
		http.ServeContent(w, r, "", mod, bytes.NewReader(injectSentShim(b)))
		return
	case "pdf":
		h.Set("Content-Security-Policy", sentCSPPDF)
		h.Set("Content-Disposition", "inline")
	case "download":
		h.Set("Content-Security-Policy", sentCSPInert)
		h.Set("Content-Disposition", `attachment; filename="`+asciiName(name)+`"`)
	default: // image, text, video, audio: ServeContent answers a player's range requests
		h.Set("Content-Security-Policy", sentCSPInert)
		h.Set("Content-Disposition", "inline")
	}
	http.ServeContent(w, r, "", mod, body)
}

// redactSentTicket keeps a sent-file ticket out of the request log.
func redactSentTicket(p string) string {
	for _, pre := range []string{"/api/rc/sentfile/raw/", shareRawPath} {
		if rest, ok := strings.CutPrefix(p, pre); ok {
			if _, name, ok := strings.Cut(rest, "/"); ok {
				return pre + "…/" + name
			}
			return pre + "…"
		}
	}
	return p
}

func asciiName(n string) string {
	return strings.Map(func(r rune) rune {
		if r < 0x20 || r > 0x7e || r == '"' || r == '\\' {
			return '_'
		}
		return r
	}, n)
}

// sentShim runs first in a served HTML file. In the opaque-origin sandbox the
// page's localStorage/sessionStorage throw; the shim replaces them with
// in-memory stores (a top-level script that reads localStorage would otherwise
// die on its first line). Inside the deck-remote viewer, localStorage is
// seeded from window.name and every write is posted to the parent, which
// keeps it in a namespace of its own; a blob download (a.download + blob URL,
// as an "Export JSON" button does) is posted to the parent too, which offers
// Save/Share. The parent accepts only these two messages, only from this frame.
const sentShim = `<script>(function(){try{
var P=(window.parent&&window.parent!==window)?window.parent:null,seed={};
try{if(typeof window.name==="string"&&window.name.indexOf("drs:")===0){seed=JSON.parse(window.name.slice(4))||{};window.name=""}}catch(e){}
function mk(persist){var m=Object.create(null);if(persist)for(var k in seed)if(typeof seed[k]==="string")m[k]=seed[k];
function post(k,v){if(persist&&P)try{P.postMessage({drSentfile:"store",key:k,value:v},"*")}catch(e){}}
var s={getItem:function(k){k=String(k);return k in m?m[k]:null},setItem:function(k,v){k=String(k);v=String(v);m[k]=v;post(k,v)},
removeItem:function(k){k=String(k);delete m[k];post(k,null)},clear:function(){for(var k in m){delete m[k];post(k,null)}},
key:function(i){var ks=Object.keys(m);return i<ks.length?ks[i]:null}};
Object.defineProperty(s,"length",{get:function(){return Object.keys(m).length}});return s}
try{Object.defineProperty(window,"localStorage",{value:mk(true),configurable:true})}catch(e){}
try{Object.defineProperty(window,"sessionStorage",{value:mk(false),configurable:true})}catch(e){}
if(!P)return;
var blobs={},oc=URL.createObjectURL;
URL.createObjectURL=function(o){var u=oc.apply(URL,arguments);if(o instanceof Blob)blobs[u]=o;return u};
function grab(a){var b=a&&a.hasAttribute&&a.hasAttribute("download")&&blobs[a.href];if(!b)return false;
P.postMessage({drSentfile:"download",name:a.getAttribute("download")||"download",blob:b},"*");return true}
var ck=HTMLAnchorElement.prototype.click;HTMLAnchorElement.prototype.click=function(){if(grab(this))return;return ck.apply(this,arguments)};
document.addEventListener("click",function(e){var a=e.target&&e.target.closest&&e.target.closest("a[download]");if(a&&grab(a))e.preventDefault()},true);
}catch(e){}})();</script>`

var (
	headTagRE = regexp.MustCompile(`(?i)<head(\s[^>]*)?>`)
	htmlTagRE = regexp.MustCompile(`(?i)<html(\s[^>]*)?>`)
	doctypeRE = regexp.MustCompile(`(?i)^\s*<!doctype[^>]*>`)
)

// injectSentShim puts the shim before any of the page's own scripts: right
// after <head>, else after <html>, else after the doctype, else first.
func injectSentShim(b []byte) []byte {
	head := b
	if len(head) > 64<<10 {
		head = head[:64<<10]
	}
	at := 0
	for _, re := range []*regexp.Regexp{headTagRE, htmlTagRE, doctypeRE} {
		if loc := re.FindIndex(head); loc != nil {
			at = loc[1]
			break
		}
	}
	out := make([]byte, 0, len(b)+len(sentShim))
	out = append(out, b[:at]...)
	out = append(out, sentShim...)
	return append(out, b[at:]...)
}
