package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// One open ask as one card (web/thumbcard.js): GET /api/rc/tower/card?ask=<id>.
//
// The page draws a card from this response alone. `card_rev` is a fingerprint of everything in it
// that the operator reads: title, question, whole text, lines, answers, hold, and the bytes of every
// page the card links to. A tap posts it back over the ordinary reply endpoint; the server builds
// the card again and sends nothing when the two differ. Tower's own `choices_rev` stays required:
// it does not cover the title or the pages.
//
// Which answers a card may send is the operator's open choice (Face ID on heavy answers). Until it
// is made, a card sends only an answer that tower marked `"heavy": false`. One marked heavy, and one
// without a mark, is refused here, whatever the page shows. The Tower list is not changed by this.

const (
	cardFormat   = "tower-card/v1"
	cardPagesMax = 12
)

// cardPage is one document the ask names, as the document viewer would open it now.
type cardPage struct {
	Path   string `json:"path"` // as written in the ask
	SHA256 string `json:"sha256,omitempty"`
	Size   int64  `json:"size,omitempty"`
	Lines  int    `json:"lines,omitempty"`
	Why    string `json:"why,omitempty"` // why it cannot be opened here
}

type towerCard struct {
	Ask         string     `json:"ask"`
	Title       string     `json:"title"`
	Text        string     `json:"text"`
	Detail      string     `json:"detail"`
	Items       []any      `json:"items"`
	Choices     []any      `json:"choices"`
	ChoicesRev  string     `json:"choices_rev"`
	Hold        string     `json:"hold"`
	HoldLabel   string     `json:"hold_label"`
	Pages       []cardPage `json:"pages"`
	Rev         string     `json:"card_rev"`
	Host        string     `json:"host"` // this machine, for "laptop" on lines written for another; not in card_rev
	GeneratedAt string     `json:"generated_at"`
}

// The page's DOC_PATH (web/markdown.js); what follows the match is checked in docPaths, because
// Go's expressions cannot look ahead.
var cardDocRE = regexp.MustCompile(`(?i)(^|[^\w./~@+-])((?:~/|\.{0,2}/)?[\w.+-]+(?:/[\w.+-]+)*\.(?:md|markdown|txt))(?::\d{1,6})?`)

func isWordByte(b byte) bool {
	return b == '_' || b >= '0' && b <= '9' || b >= 'a' && b <= 'z' || b >= 'A' && b <= 'Z'
}

// docPaths lists the documents a text names, each once, in order. The line "Checked: …" names what
// tower read, not what the operator is asked to read: its paths are not offered.
func docPaths(text string) []string {
	var out []string
	seen := map[string]bool{}
	for _, line := range strings.Split(text, "\n") {
		if strings.HasPrefix(strings.ToLower(strings.TrimSpace(line)), "checked:") {
			continue
		}
		for pos := 0; pos < len(line); {
			m := cardDocRE.FindStringSubmatchIndex(line[pos:])
			if m == nil {
				break
			}
			p, end := line[pos+m[4]:pos+m[5]], pos+m[1]
			pos = end
			if end < len(line) {
				if c := line[end]; isWordByte(c) || strings.IndexByte("/@+-", c) >= 0 || c == '.' && end+1 < len(line) && isWordByte(line[end+1]) {
					continue
				}
			}
			if !strings.Contains(p, "/") && strings.HasSuffix(strings.ToLower(p), ".txt") || seen[p] {
				continue
			}
			seen[p] = true
			out = append(out, p)
		}
	}
	return out
}

func (s *server) readCardPage(req string) cardPage {
	p := cardPage{Path: req}
	cfg := s.docConfig()
	real, root, e := resolveDoc(cfg, s.cfg.homeDir, req, s.cfg.towerRootDir())
	var d *docResult
	if e == nil {
		d, e = readDoc(real, root, cfg)
	}
	if e != nil {
		p.Why = e.msg
		return p
	}
	p.SHA256, p.Size = d.SHA256, d.Size
	p.Lines = strings.Count(strings.TrimSuffix(d.Content, "\n"), "\n") + 1
	return p
}

// askTitle reads tower's state/asks.json: the overview does not carry the title. "" when there is no
// such file or no title; a file that cannot be read is an error, never "no title".
func (s *server) askTitle(id string) (string, error) {
	doc, _, _, err := s.towerAsks.load()
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	a, _ := doc[id].(map[string]any)
	t, _ := a["title"].(string)
	return strings.TrimSpace(t), nil
}

// buildCard makes the card of one ask of the current overview.
func (s *server) buildCard(ask map[string]any) (*towerCard, error) {
	str := func(k string) string { v, _ := ask[k].(string); return v }
	list := func(k string) []any { v, _ := ask[k].([]any); return append([]any{}, v...) }
	c := &towerCard{Ask: str("id"), Text: str("text"), Detail: str("detail"), Items: list("items"), Choices: list("choices"), ChoicesRev: str("choices_rev"), Pages: []cardPage{}, Host: sentHost()}
	h := holdOf(ask)
	c.Hold, c.HoldLabel = h.why, h.label
	var err error
	if c.Title, err = s.askTitle(c.Ask); err != nil {
		return nil, err
	}
	paths := docPaths(c.Text + "\n" + c.Detail)
	if len(paths) > cardPagesMax {
		paths = paths[:cardPagesMax] // the page links only what is listed here
	}
	for _, p := range paths {
		c.Pages = append(c.Pages, s.readCardPage(p))
	}
	b, err := json.Marshal([]any{cardFormat, c.Ask, c.Title, c.Text, c.Detail, c.Items, c.Choices, c.ChoicesRev, c.Hold, c.HoldLabel, c.Pages})
	if err != nil {
		return nil, err
	}
	sum := sha256.Sum256(b)
	c.Rev = hex.EncodeToString(sum[:])
	return c, nil
}

// choiceLight: tower marked this answer as one that deletes nothing, spends nothing, gives no right
// and can be undone. Only an explicit false counts.
func choiceLight(ask map[string]any, reply string) bool {
	list, _ := ask["choices"].([]any)
	for _, it := range list {
		if m, _ := it.(map[string]any); m != nil && m["reply"] == reply {
			heavy, marked := m["heavy"].(bool)
			return marked && !heavy
		}
	}
	return false
}

// cardRefusal is what a tap on a card must pass on top of a tap in the list: the caller has checked
// that the ask still is the revision tapped and offers this answer. code 0: go on.
func (s *server) cardRefusal(ask map[string]any, req towerReplyReq) (int, map[string]any) {
	if !choiceLight(ask, req.Text) {
		return http.StatusConflict, map[string]any{"code": "waits_for_choice", "error": "this answer waits for your choice about Face ID: nothing was sent"}
	}
	c, err := s.buildCard(ask)
	if err != nil {
		return http.StatusServiceUnavailable, map[string]any{"code": "card_unchecked", "error": "the card could not be checked: nothing was sent"}
	}
	if c.Rev != req.CardRev {
		return http.StatusConflict, map[string]any{"code": "ask_changed", "error": "this ask or a page it links to changed since the card was drawn: nothing was sent"}
	}
	return 0, nil
}

// GET /api/rc/tower/card?ask=<id>. Behind authAct: it reads what the document viewer reads, for the
// same phone and login.
func (s *server) handleTowerCard(w http.ResponseWriter, r *http.Request) {
	if s.tower == nil {
		httpError(w, http.StatusNotFound, "tower is not configured")
		return
	}
	ask, ok := s.tower.ask(strings.TrimSpace(r.URL.Query().Get("ask")))
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]any{"code": "ask_closed", "error": "this ask is closed"})
		return
	}
	c, err := s.buildCard(ask)
	if err != nil {
		httpError(w, http.StatusServiceUnavailable, "the card could not be made: tower's ask list is unreadable")
		return
	}
	if doc, _, _, err := s.tower.load(); err == nil {
		c.GeneratedAt, _ = doc["generated_at"].(string)
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, c)
}

func towerAsksPath(c config) string {
	if root := c.towerRootDir(); root != "" {
		return filepath.Join(root, "state", "asks.json")
	}
	return ""
}
