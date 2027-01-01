package main

import (
	"encoding/json"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// Phone-row log (session-store design F3, operator decision D7: JSONL).
//
// Every message the phone sends, and every state it passes through (sent,
// queued, delivering, delivered, unconfirmed, failed, stopping…), is appended as
// one JSON line to <state dir>/deck-remote-phone-rows.jsonl. The log is
// write-only for now: it is the durable record of "what the phone sent and what
// became of it" that survives a deck-remote restart, and the input for a later
// slice that serves phone rows back after a reload.
//
// The design doc fixes the format (JSONL) but neither a path nor rotation; chosen
// here, next to the other deck-remote logs (doc reads, tower actions): the file
// is 0600; at phoneLogMax it is renamed to <name>.1 (replacing the previous
// generation) and a fresh file starts, so at most ~2×phoneLogMax stays on disk.
// Message text is logged (once, on the event that carries it) because without it
// the log could not restore a row; it is capped at phoneLogTextMax bytes.

const (
	phoneLogName    = "deck-remote-phone-rows.jsonl"
	phoneLogMax     = 4 << 20
	phoneLogTextMax = 4096
)

type phoneLog struct {
	mu   sync.Mutex
	path string // "" = disabled

	// Texts the phone sent, oldest first (from the log on first use, then from
	// tap), so history can tell a phone send from another session's message.
	sent   []phoneSent
	loaded bool

	// What became of each phone request, by requestId (claim); order is oldest first.
	asks  map[string]*phoneAsk
	order []string
}

type phoneAsk struct {
	session, text string
	state         map[string]any // the latest ask-state fields; nil until the first one
}

const phoneAskKeep = 512

// phoneAskFields is what a repeated request gets back of the latest ask-state event.
var phoneAskFields = []string{"sessionId", "sendId", "state", "error", "retryable", "reason", "statusTs", "landedRowId", "handover"}

type phoneSent struct {
	session, text string
	at            int64 // unix seconds the phone sent it
}

const (
	phoneSentKeep = 512
	// A send can wait out a long turn in agent-deck's queue before it lands.
	phoneEchoWindow = 3 * 3600
	// Transcript and server clocks are the same host, but the transcript stamps
	// the landing and the log the "sent" event: allow a little either way.
	phoneEchoSkew = 120
)

func newPhoneLog(home string) *phoneLog {
	if home == "" && os.Getenv("DECK_REMOTE_STATE_DIR") == "" {
		return &phoneLog{}
	}
	return &phoneLog{path: filepath.Join(stateDir(home), phoneLogName)}
}

// tap is installed as the SSE hub's publish hook; it records ask-state events
// that belong to a phone request.
func (p *phoneLog) tap(ev any) {
	m, ok := ev.(map[string]any)
	if ok && m["type"] == "slash-result" { // the only news of how a slash command ended
		res := map[string]any{"type": "ask-state", "state": "sent", "slash": true}
		for _, k := range []string{"requestId", "sessionId", "error", "retryable"} {
			res[k] = m[k]
		}
		if e, _ := m["error"].(string); e != "" {
			res["state"] = "failed"
		}
		m = res
	}
	if !ok || m["type"] != "ask-state" {
		return
	}
	req, _ := m["requestId"].(string)
	if req == "" {
		return // e.g. the interrupt's "stopping" has no request
	}
	p.mu.Lock()
	p.loadLocked()
	p.noteLocked(req, m)
	p.mu.Unlock()
	if p.path == "" {
		return
	}
	rec := map[string]any{"ts": time.Now().UTC().Format(time.RFC3339), "requestId": req}
	for _, k := range []string{"sessionId", "sendId", "state", "position", "error", "retryable", "slash", "reason", "statusTs", "targetStatus", "attempts", "landedRowId", "redeliveryReason", "redeliveryOutcome", "operationId", "handover"} {
		if v, ok := m[k]; ok && v != nil && v != "" && v != false {
			rec[k] = v
		}
	}
	if text, _ := m["text"].(string); text != "" {
		if len(text) > phoneLogTextMax {
			text = strings.ToValidUTF8(text[:phoneLogTextMax], "")
			rec["textTruncated"] = true
		}
		rec["text"] = text
	}
	b, err := json.Marshal(rec)
	if err != nil {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.loadLocked() // before this line is written, or it would be read back twice
	if sess, _ := m["sessionId"].(string); sess != "" && rec["text"] != nil {
		p.remember(sess, rec["text"].(string), time.Now().Unix())
	}
	if fi, err := os.Stat(p.path); err == nil && fi.Size() >= phoneLogMax {
		_ = os.Rename(p.path, p.path+".1")
	}
	f, err := os.OpenFile(p.path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		log.Printf("phone log: %v", err)
		return
	}
	defer f.Close()
	_, _ = f.Write(append(b, '\n'))
}

// claim registers a phone request before its message goes anywhere. known: this id was here
// before, so nothing may be sent for it again; prior is then what became of it, or nil when the id
// came with another session or text.
func (p *phoneLog) claim(req, session, text string) (prior map[string]any, known bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.loadLocked()
	if a := p.asks[req]; a != nil {
		if a.session != session || a.text != phoneText(text) {
			return nil, true
		}
		return a.event(req), true
	}
	p.askLocked(req).session, p.asks[req].text = session, phoneText(text)
	return nil, false
}

// outcome is the latest known state of a phone request, or nil when this session has no such one.
func (p *phoneLog) outcome(req, session string) map[string]any {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.loadLocked()
	a := p.asks[req]
	if a == nil || a.session != session {
		return nil
	}
	return a.event(req)
}

func (a *phoneAsk) event(req string) map[string]any {
	ev := map[string]any{"type": "ask-state", "requestId": req, "sessionId": a.session, "state": "sent", "handover": true}
	if a.state != nil {
		delete(ev, "handover")
	}
	for k, v := range a.state {
		ev[k] = v
	}
	return ev
}

// forget drops a claim whose message certainly went nowhere.
func (p *phoneLog) forget(req string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	delete(p.asks, req)
}

func (p *phoneLog) askLocked(req string) *phoneAsk {
	if a := p.asks[req]; a != nil {
		return a
	}
	if p.asks == nil {
		p.asks = map[string]*phoneAsk{}
	}
	p.asks[req] = &phoneAsk{}
	p.order = append(p.order, req)
	if n := len(p.order) - phoneAskKeep; n > 0 {
		for _, old := range p.order[:n] {
			delete(p.asks, old)
		}
		p.order = append([]string(nil), p.order[n:]...)
	}
	return p.asks[req]
}

func (p *phoneLog) noteLocked(req string, m map[string]any) {
	a := p.askLocked(req)
	if v, _ := m["sessionId"].(string); v != "" {
		a.session = v
	}
	if v, _ := m["text"].(string); v != "" {
		a.text = phoneText(v)
	}
	st := map[string]any{}
	for _, k := range phoneAskFields {
		if v, ok := m[k]; ok && v != nil && v != "" {
			st[k] = v
		}
	}
	a.state = st
}

func phoneText(text string) string {
	if len(text) > phoneLogTextMax {
		return strings.ToValidUTF8(text[:phoneLogTextMax], "")
	}
	return text
}

func (p *phoneLog) remember(session, text string, at int64) {
	p.sent = append(p.sent, phoneSent{session: session, text: normText(text), at: at})
	if n := len(p.sent) - phoneSentKeep; n > 0 {
		p.sent = append([]phoneSent(nil), p.sent[n:]...)
	}
}

// loadLocked reads the sent texts back from both log generations, once.
func (p *phoneLog) loadLocked() {
	if p.loaded || p.path == "" {
		return
	}
	p.loaded = true
	for _, path := range []string{p.path + ".1", p.path} {
		b, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		for _, line := range strings.Split(string(b), "\n") {
			var rec struct {
				Ts        string `json:"ts"`
				SessionID string `json:"sessionId"`
				Text      string `json:"text"`
			}
			if json.Unmarshal([]byte(line), &rec) != nil {
				continue
			}
			var m map[string]any
			if json.Unmarshal([]byte(line), &m) == nil {
				if req, _ := m["requestId"].(string); req != "" {
					if m["handover"] == true { // that deck-remote stopped with the message in its hands
						m["state"], m["error"] = "unconfirmed", "deck-remote restarted while handing this over"
					}
					p.noteLocked(req, m)
				}
			}
			if rec.SessionID == "" || rec.Text == "" {
				continue
			}
			t, err := time.Parse(time.RFC3339, rec.Ts)
			if err != nil {
				continue
			}
			p.remember(rec.SessionID, rec.Text, t.Unix())
		}
	}
}

// markSends puts the send and request id on the rows that are the landing of a phone message, so the
// phone matches its own copy by the send and not by the text. agent-deck's receipt names the row. Its id
// for a prompt that was typed while the agent worked has the time of the queue, ours the time on the
// absorbed line: same text hash, at most queueSkew apart.
func (p *phoneLog) markSends(session string, msgs []histMsg) []histMsg {
	if p == nil {
		return msgs
	}
	p.mu.Lock()
	p.loadLocked()
	type landed struct{ req, send, row string }
	var all []landed
	for _, req := range p.order {
		a := p.asks[req]
		if a == nil || a.session != session || a.state == nil {
			continue
		}
		row, _ := a.state["landedRowId"].(string)
		send, _ := a.state["sendId"].(string)
		if row != "" && send != "" {
			all = append(all, landed{req, send, row})
		}
	}
	p.mu.Unlock()
	if len(all) == 0 {
		return msgs
	}
	byID := map[string]int{}
	queued := map[string][]int{} // text hash -> rows
	for i, m := range msgs {
		if m.Role != "user" || m.ID == "" {
			continue
		}
		byID[m.ID] = i
		if _, hash, ok := queueRowID(m.ID); ok {
			queued[hash] = append(queued[hash], i)
		}
	}
	var out []histMsg
	mark := func(i int, l landed) {
		if out == nil {
			out = append([]histMsg(nil), msgs...)
		}
		out[i].SendID, out[i].RequestID = l.send, l.req
	}
	for _, l := range all {
		if i, ok := byID[l.row]; ok {
			mark(i, l)
			continue
		}
		at, hash, ok := queueRowID(l.row)
		if !ok {
			continue
		}
		best, near := -1, queueSkew+1
		for _, i := range queued[hash] {
			if out != nil && out[i].SendID != "" {
				continue
			}
			t, _, _ := queueRowID(msgs[i].ID)
			if d := t.Sub(at).Abs(); d < near {
				best, near = i, d
			}
		}
		if best >= 0 {
			mark(best, l)
		}
	}
	if out == nil {
		return msgs
	}
	return out
}

const queueSkew = 10 * time.Second

// queueRowID takes a "queue:<ts>:<hash>" row id apart (queuedID).
func queueRowID(id string) (at time.Time, hash string, ok bool) {
	rest, found := strings.CutPrefix(id, "queue:")
	i := strings.LastIndexByte(rest, ':')
	if !found || i < 0 {
		return time.Time{}, "", false
	}
	at, err := time.Parse(time.RFC3339, rest[:i])
	return at, rest[i+1:], err == nil
}

// normText compares message texts modulo whitespace runs.
func normText(s string) string { return strings.Join(strings.Fields(s), " ") }

// claimEchoes turns a session's peer rows that are the phone's own sends back
// into the operator's rows. A phone message reaches the target through
// agent-deck, and Claude Code files it as a peer message from "unknown"; the
// phone also shows it as its own bubble, so it appeared twice, and agent-deck's
// landed check, looking for a typed prompt, called it unconfirmed. A peer row
// is the echo of a send when it has no sender session (from "" or "unknown"),
// its text equals a send logged for this session, and it landed within
// [sent-phoneEchoSkew, sent+phoneEchoWindow]. One send claims at most one row,
// oldest first. The row becomes Role "user", Origin "phone".
func (p *phoneLog) claimEchoes(session string, msgs []histMsg) []histMsg {
	if p == nil || p.path == "" {
		return msgs
	}
	p.mu.Lock()
	p.loadLocked()
	var sent []phoneSent
	for _, e := range p.sent {
		if e.session == session {
			sent = append(sent, e)
		}
	}
	p.mu.Unlock()
	if len(sent) == 0 {
		return msgs
	}
	used := make([]bool, len(sent))
	var out []histMsg
	for i, m := range msgs {
		if m.Role != "peer" || m.Sender != "" || (m.Origin != "peer:" && m.Origin != "peer:unknown") {
			continue
		}
		text := normText(m.Content)
		for j, e := range sent {
			if used[j] || e.text != text || m.Ts < e.at-phoneEchoSkew || m.Ts > e.at+phoneEchoWindow {
				continue
			}
			used[j] = true
			if out == nil {
				out = append([]histMsg(nil), msgs...)
			}
			out[i].Role, out[i].Kind, out[i].Origin = "user", "user", "phone"
			break
		}
	}
	if out == nil {
		return msgs
	}
	return out
}
