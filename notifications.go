package main

import (
	"cmp"
	"encoding/json"
	"log"
	"net/http"
	"os"
	"slices"
	"strconv"
	"strings"
	"time"
)

// The notification inbox. Every push that passes the per-kind prefs is
// recorded here with its FULL body: the Web Push wire copy is a 140-rune
// preview (and iOS truncates further), so without this a notification is
// unreadable and a tap has nowhere to land. Recorded even when foreground
// suppression skips the OS notification — the user opted into that kind.
// Read state is per device and lives in the PWA (localStorage).

const (
	notifKeep    = 200  // newest entries kept on disk
	notifBodyMax = 8000 // runes of body kept per entry
)

type notification struct {
	PromptID     string `json:"promptId,omitempty"`
	AttentionID  string `json:"attentionId,omitempty"`
	Obs          int64  `json:"obs,omitempty"`
	ResolvedObs  int64  `json:"resolvedObs,omitempty"`
	ResolvedBy   string `json:"resolvedBy,omitempty"` // closedBy*; "" = no longer open, by whom is not known
	Unanchored   bool   `json:"unanchored,omitempty"`
	Pane         string `json:"pane,omitempty"`
	TranscriptID string `json:"transcriptId,omitempty"`
	Frame        string `json:"frame,omitempty"`
	ID           string `json:"id"`
	At           int64  `json:"at"` // unix milliseconds
	Kind         string `json:"kind"`
	SessionID    string `json:"sessionId,omitempty"`
	Title        string `json:"title"`
	Body         string `json:"body"`
	// Hold is set when the push of a prompt waited, or still does (prompt_hold.go).
	Hold *promptHold `json:"hold,omitempty"`
	// File is set on kind "file": the SendUserFile card (sentfile.go).
	File *sentCard `json:"file,omitempty"`
}

// cardWire is a notification plus what is true of it at this moment; State is
// never stored (attention_ledger.go cardState).
type cardWire struct {
	notification
	State    string `json:"state,omitempty"`
	StateObs int64  `json:"stateObs,omitempty"` // open: the observation behind it, comparable with attentionObs
	StateAge int64  `json:"stateAge,omitempty"` // open: ms since that observation
}

func (s *server) cardWire(n notification) cardWire {
	now := time.Now()
	w := cardWire{notification: n, State: s.cardState(n, now)}
	if w.State == "open" {
		row, _ := s.attn.get(n.SessionID)
		w.StateObs, w.StateAge = row.Obs, max(0, now.Sub(row.seenAt).Milliseconds())
	}
	return w
}

func (pm *pushManager) notif(id string) (notification, bool) {
	pm.mu.Lock()
	defer pm.mu.Unlock()
	for _, n := range pm.notifs {
		if n.ID == id {
			return n, true
		}
	}
	return notification{}, false
}

func (pm *pushManager) loadNotifs() {
	b, err := os.ReadFile(pm.notifPath)
	if err != nil {
		return
	}
	var ns []notification
	if err := json.Unmarshal(b, &ns); err != nil {
		log.Printf("notifications: ignoring unreadable %s: %v", pm.notifPath, err)
		return
	}
	pm.notifs = ns
}

func (pm *pushManager) saveNotifsLocked() error {
	b, _ := json.Marshal(pm.notifs)
	tmp := pm.notifPath + ".tmp"
	err := os.WriteFile(tmp, b, 0o600)
	if err == nil {
		err = os.Rename(tmp, pm.notifPath)
	}
	if err != nil {
		log.Printf("notifications: save: %v", err)
	}
	return err
}

// record appends p to the inbox, trims it to notifKeep, persists it before
// any live delivery. IDs are base-36 nanoseconds: unique, and they
// sort in arrival order.
func (pm *pushManager) record(p pushPayload) notification {
	body := []rune(strings.TrimSpace(p.Body))
	if len(body) > notifBodyMax {
		body = append(body[:notifBodyMax], '…')
	}
	now := time.Now()
	n := notification{
		PromptID: p.prompt.PromptID, AttentionID: p.prompt.ID, Obs: p.prompt.Obs, Unanchored: p.prompt.unanchored, Pane: p.prompt.pane, TranscriptID: cmp.Or(p.prompt.transcriptID, p.transcript), Frame: p.prompt.frame,
		ID:        strconv.FormatInt(now.UnixNano(), 36),
		At:        now.UnixMilli(),
		Kind:      p.Kind,
		SessionID: p.SessionID,
		Title:     p.Title,
		Body:      string(body),
		File:      p.File,
	}
	pm.mu.Lock()
	pm.startHoldLocked(&n, p.prompt, now)
	pm.notifs = append(pm.notifs, n)
	if over := len(pm.notifs) - notifKeep; over > 0 {
		// This is a soft limit when all entries are live prompts.
		kept := pm.notifs[:0]
		for _, entry := range pm.notifs {
			if over > 0 && !entry.openPrompt() {
				over--
				continue
			}
			kept = append(kept, entry)
		}
		clear(pm.notifs[len(kept):])
		pm.notifs = kept
	}
	if pm.saveNotifsLocked() != nil && n.held() {
		// A restart would not know of this hold, so there is none.
		t := pm.holds[n.ID]
		t.cards = slices.DeleteFunc(t.cards, func(id string) bool { return id == n.ID })
		delete(pm.holds, n.ID)
		n.Hold = nil
		pm.notifs[len(pm.notifs)-1].Hold = nil
	}
	pm.mu.Unlock()
	return n
}

// listNotifs returns up to limit entries, newest first, older than the entry
// with ID before (all entries when before is empty or unknown).
func (pm *pushManager) listNotifs(limit int, before string) []notification {
	pm.mu.Lock()
	defer pm.mu.Unlock()
	end := len(pm.notifs)
	if before != "" {
		for i, n := range pm.notifs {
			if n.ID == before {
				end = i
				break
			}
		}
	}
	out := make([]notification, 0, limit)
	for i := end - 1; i >= 0 && len(out) < limit; i-- {
		out = append(out, pm.notifs[i])
	}
	return out
}

// handleNotifications serves the inbox: GET /api/rc/notifications?limit=&before=
func (s *server) handleNotifications(w http.ResponseWriter, r *http.Request) {
	limit := 50
	if v, err := strconv.Atoi(r.URL.Query().Get("limit")); err == nil && v > 0 {
		limit = min(v, notifKeep)
	}
	list := []cardWire{}
	if s.push != nil {
		for _, n := range s.push.listNotifs(limit, r.URL.Query().Get("before")) {
			list = append(list, s.cardWire(n))
		}
		list = s.refreshSentSoon(withProfile(r.Context(), reqProfile(r)), list)
	}
	writeJSON(w, http.StatusOK, map[string]any{"notifications": list})
}

// shows reports whether info is the prompt on this card. The ledger keeps one
// prompt ID for dialogs whose edges it cannot find, because their text changes with
// every redraw; there only the card's own text is proof that it is not another one.
func (n notification) shows(info attentionInfo) bool {
	return n.PromptID != "" && info.PromptID == n.PromptID && (!n.Unanchored || info.ID == n.AttentionID)
}

func (n notification) openPrompt() bool {
	return n.ResolvedObs == 0 && (n.Kind == "approval" || n.Kind == "question")
}

// A later transcript can identify a card first seen only on screen. Save
// this even when there is no verdict: it must survive a cold restart.
func (pm *pushManager) learnTranscript(session, prompt, transcript string) {
	pm.mu.Lock()
	defer pm.mu.Unlock()
	for i := range pm.notifs {
		n := &pm.notifs[i]
		if n.SessionID == session && n.PromptID == prompt && n.openPrompt() && n.TranscriptID == "" {
			n.TranscriptID = transcript
			pm.saveNotifsLocked()
			return
		}
	}
}

// Only explicit proofs change a verdict. The empty ID denotes unbound legacy
// or external cards; it is never inferred from an empty set of current prompts.
func (pm *pushManager) resolve(id string, obs int64, proven map[string]bool, by map[string]string) []string {
	pm.mu.Lock()
	defer pm.mu.Unlock()
	var ids []string
	for i := range pm.notifs {
		n := &pm.notifs[i]
		if n.SessionID != id || !n.openPrompt() || !proven[n.PromptID] {
			continue
		}
		n.ResolvedObs, n.ResolvedBy = obs, by[n.PromptID]
		ids = append(ids, n.ID)
	}
	if len(ids) > 0 {
		pm.saveNotifsLocked()
	}
	return ids
}

// claimClosed names who closed a card that is already closed without a name. It
// never closes one. Returns the card's ID when it changed.
func (pm *pushManager) claimClosed(session string, target attentionInfo, by string) string {
	if pm == nil || target.PromptID == "" {
		return ""
	}
	pm.mu.Lock()
	defer pm.mu.Unlock()
	for i := range pm.notifs {
		n := &pm.notifs[i]
		if n.SessionID == session && n.shows(target) && n.ResolvedObs != 0 && n.ResolvedBy == "" {
			n.ResolvedBy = by
			pm.saveNotifsLocked()
			return n.ID
		}
	}
	return ""
}
