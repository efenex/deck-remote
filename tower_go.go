package main

// A session on another machine that waits for one word of the operator. This server does not send it and
// cannot: tower's overview gives a link to a page that the other machine serves itself, with its own Face ID
// (`go_page` of an ask). Here the card shows that link, and how tower's look-up script says the session stands.
//
// Off unless --tower-go-page names that page (https://host:port/): every session on this machine can write the
// overview, so a link to any other address never reaches the card, where it would look like the real page.

import (
	"encoding/json"
	"net/http"
	"net/url"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

const (
	goMax     = 6
	goFresh   = 10 * time.Second
	goTimeout = 40 * time.Second
)

type goLink struct {
	Title string `json:"title"`
	Word  string `json:"word"`
	Label string `json:"label,omitempty"`
	URL   string `json:"url"`
}

var goWordRE = regexp.MustCompile(`^go [A-Za-z0-9._:,=+ -]{1,77}$`)

// goLinks reads the links of an ask; one that is not in order is left out.
func goLinks(ask map[string]any, page string) []goLink {
	own, err := url.Parse(strings.TrimSpace(page))
	if err != nil || own.Scheme != "https" || own.Host == "" {
		return nil
	}
	list, _ := ask["go_page"].([]any)
	var out []goLink
	for _, it := range list {
		m, _ := it.(map[string]any)
		str := func(k string) string { s, _ := m[k].(string); return s }
		g := goLink{Title: str("title"), Word: str("word"), Label: oneLineGo(str("label"), 80), URL: str("url")}
		u, err := url.Parse(g.URL)
		if err != nil || u.Scheme != "https" || u.Host != own.Host || u.User != nil || u.Path != "/" || u.RawQuery != "" || g.Title == "" || len(g.Title) > 64 || !goWordRE.MatchString(g.Word) || len(out) == goMax {
			continue
		}
		out = append(out, g)
	}
	return out
}

// goLooks keeps the last look per ask: a card that is drawn again asks the other machine once.
type goLooks struct {
	mu sync.Mutex
	at map[string]time.Time
	is map[string]json.RawMessage
}

// GET /api/rc/tower/go?ask=<id>: {"go": [{"state", "since"}]} in the order of the card's links. Behind authAct.
func (s *server) handleTowerGo(w http.ResponseWriter, r *http.Request) {
	id := strings.TrimSpace(r.URL.Query().Get("ask"))
	ask, ok := s.tower.ask(id)
	if !ok || len(goLinks(ask, s.cfg.towerGoPage)) == 0 || strings.HasPrefix(id, "-") {
		httpError(w, http.StatusNotFound, "nothing waits for a go here")
		return
	}
	l := &s.goLook
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.at == nil {
		l.at, l.is = map[string]time.Time{}, map[string]json.RawMessage{}
	}
	if time.Since(l.at[id]) > goFresh {
		rc, out := s.runBangIn(goTimeout, []string{"python3", "-I", filepath.Join(s.cfg.towerRootDir(), "scripts", "go_look.py"), id}, nil)
		var v struct {
			Go []struct {
				State string `json:"state"`
				Since string `json:"since,omitempty"`
			} `json:"go"`
		}
		if rc != 0 || json.Unmarshal([]byte(lastLine(out)), &v) != nil {
			httpError(w, http.StatusBadGateway, "the look at the session did not work")
			return
		}
		clear(l.at)
		clear(l.is)
		l.is[id], _ = json.Marshal(v)
		l.at[id] = time.Now()
	}
	w.Header().Set("Cache-Control", "no-store")
	_ = writeJSON(w, http.StatusOK, l.is[id])
}
