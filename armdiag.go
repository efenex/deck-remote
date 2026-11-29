package main

// Arm self-diagnostic (task deckremote-arm-diag-1129). Safari reports every failed Vault fetch
// from the arm sheet as a bare TypeError "Load failed" and Web Inspector may not attach, so the
// PWA runs a probe ladder against the Vault origin (web/armdiag.js) and reports it here:
//
//	POST /api/rc/arm-diag   the phone's ladder; one line in the log, the last armDiagKeep in memory
//	GET  /api/rc/arm-diag   {"reports":[…]} oldest first, so tower reads them without the phone
//
// Both sit behind s.auth like the other /api/rc reads. The body is decoded into a typed struct and
// every string is capped, flattened to one line and stripped of URL queries before it is stored or
// logged: a report can hold statuses, error names/messages, timings and policy text, never a
// token, nonce or auth code (the ladder never records those; this is the second fence).

import (
	"encoding/json"
	"log"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"
)

const (
	armDiagKeep     = 20
	armDiagMaxBody  = 32 << 10
	armDiagMaxSteps = 24
	armDiagMaxStr   = 400
	armDiagMaxPolic = 1200
)

type armDiagStep struct {
	ID      string `json:"id"`
	What    string `json:"what,omitempty"`
	OK      bool   `json:"ok"`
	Status  int    `json:"status,omitempty"`
	Type    string `json:"type,omitempty"` // Response.type: cors | opaque | basic …
	Name    string `json:"name,omitempty"` // e.name of a rejection
	Message string `json:"message,omitempty"`
	Note    string `json:"note,omitempty"`
	MS      int    `json:"ms"`
}

type armDiagViolation struct {
	Directive string `json:"directive,omitempty"`
	Blocked   string `json:"blocked,omitempty"` // origin only
	Policy    string `json:"policy,omitempty"`
}

type armDiagReport struct {
	At         string             `json:"at,omitempty"` // server time, set on receipt
	Device     string             `json:"device,omitempty"`
	Trigger    string             `json:"trigger,omitempty"` // button | fail:<phase>
	Verdict    string             `json:"verdict,omitempty"` // the phone's one-line reading
	Vault      string             `json:"vault,omitempty"`
	Env        map[string]string  `json:"env,omitempty"`
	Steps      []armDiagStep      `json:"steps"`
	Violations []armDiagViolation `json:"violations,omitempty"`
}

type armDiagRing struct {
	mu      sync.Mutex
	reports []armDiagReport
}

func (r *armDiagRing) add(rep armDiagReport) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.reports = append(r.reports, rep)
	if n := len(r.reports) - armDiagKeep; n > 0 {
		r.reports = append([]armDiagReport(nil), r.reports[n:]...)
	}
}

func (r *armDiagRing) list() []armDiagReport {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]armDiagReport{}, r.reports...)
}

// Query strings (state, code, client_nonce, token) must never be stored: blank every value in
// anything that looks like ?k=v&k=v.
var armDiagQueryRe = regexp.MustCompile(`([?&][A-Za-z0-9_.\-]+)=[^\s&#"')]*`)

func armDiagStr(s string, max int) string {
	s = armDiagQueryRe.ReplaceAllString(s, "$1=…")
	return oneLineGo(strings.ToValidUTF8(s, ""), max)
}

// clean returns the report with every string made safe to store and log.
func (rep armDiagReport) clean() armDiagReport {
	out := armDiagReport{
		Device: armDiagStr(rep.Device, 80), Trigger: armDiagStr(rep.Trigger, 80),
		Verdict: armDiagStr(rep.Verdict, armDiagMaxStr), Vault: armDiagStr(rep.Vault, 200),
		Steps: []armDiagStep{},
	}
	if len(rep.Env) > 0 {
		out.Env = map[string]string{}
		for k, v := range rep.Env {
			if len(out.Env) >= 40 {
				break
			}
			out.Env[armDiagStr(k, 40)] = armDiagStr(v, armDiagMaxPolic)
		}
	}
	for i, st := range rep.Steps {
		if i >= armDiagMaxSteps {
			break
		}
		st.ID, st.What = armDiagStr(st.ID, 40), armDiagStr(st.What, 120)
		st.Type, st.Name = armDiagStr(st.Type, 20), armDiagStr(st.Name, 60)
		st.Message, st.Note = armDiagStr(st.Message, armDiagMaxStr), armDiagStr(st.Note, armDiagMaxStr)
		out.Steps = append(out.Steps, st)
	}
	for i, v := range rep.Violations {
		if i >= 8 {
			break
		}
		out.Violations = append(out.Violations, armDiagViolation{
			Directive: armDiagStr(v.Directive, 60), Blocked: armDiagStr(v.Blocked, 120), Policy: armDiagStr(v.Policy, armDiagMaxPolic),
		})
	}
	return out
}

// POST /api/rc/arm-diag
func (s *server) handleArmDiagPost(w http.ResponseWriter, r *http.Request) {
	var in armDiagReport
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, armDiagMaxBody)).Decode(&in); err != nil {
		httpError(w, http.StatusBadRequest, "bad json")
		return
	}
	rep := in.clean()
	if dt, ok := s.tokens.find(bearerHeaderOnly(r)); ok {
		rep.Device = armDiagStr(dt.Name, 80) // a device token's own name beats what the body claims
	}
	rep.At = time.Now().UTC().Format(time.RFC3339)
	s.armDiag.add(rep)
	line, _ := json.Marshal(rep) // JSON escapes newlines: one report is one log line
	log.Printf("arm-diag: %s", line)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "kept": len(s.armDiag.list())})
}

// GET /api/rc/arm-diag
func (s *server) handleArmDiagGet(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"reports": s.armDiag.list()})
}
