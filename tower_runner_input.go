package main

// The input row and the stop of a script file that runs (tower reports/phone-step1-1227/design.md).
//
//   POST /api/rc/tower/runner/input {elevation, run, ticket, text}   one line for the terminal of the script. It goes to
//        `run_bang.py runner input` on standard input: never in an argument, the environment, a log or an answer. Tower's loop
//        decides (this phone, this run, the ticket of the question he saw, one line at a time); nothing is sent twice from here.
//        {…, void: true} without text takes the ticket of a Send without an answer back; tower says whether it was used.
//   POST /api/rc/tower/runner/stop  {elevation, run}                 → `run_bang.py runner stop`; `first` in the answer to a
//        later stop: when the first one came (it gives the script no new time)
//
// Both behind authAct and run:mut. The action log holds who, which run, allowed or not; not the text and not its length. A failure
// never passes on what tower printed: only a refusal code of a known shape.

import (
	"encoding/json"
	"net/http"
	"regexp"
	"time"
	"unicode"
	"unicode/utf8"
)

// towerStdin is the context key under which runBangIn's bytes reach the test seam (towerExec).
type towerStdin struct{}

const runnerInputMax = 1000 // bytes, as tower (runbang/live.py TEXT_MAX)

// runnerLiveTimeout is shorter than the phone's own 12 seconds (web/network.js), so that the phone hears how it went.
const runnerLiveTimeout = 10 * time.Second

var (
	runnerRunRe    = regexp.MustCompile(`^[A-Za-z0-9._][A-Za-z0-9._:-]{0,299}$`)
	runnerRefuseRe = regexp.MustCompile(`^[a-z][a-z-]{2,39}$`)
)

func runnerInputOK(text string) bool {
	if len(text) > runnerInputMax || !utf8.ValidString(text) {
		return false
	}
	for _, c := range text {
		if unicode.IsControl(c) || c == '\u2028' || c == '\u2029' {
			return false
		}
	}
	return true
}

// runnerLive answers one request about the running script. The text, when there is one, stands in `in` only.
func (s *server) runnerLive(w http.ResponseWriter, r *http.Request, op string) {
	entry := map[string]any{"action": "runner/" + op, "allowed": false, "login": tsLogin(r)}
	refuse := s.runnerRefuser(w, entry)
	w.Header().Set("Cache-Control", "no-store")
	dt, why := s.runnerActor(r)
	entry["device"] = dt.Name
	var req struct {
		Elevation string  `json:"elevation"`
		Run       string  `json:"run"`
		Ticket    string  `json:"ticket"`
		Text      *string `json:"text"`
		Void      bool    `json:"void"`
	}
	err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16384)).Decode(&req)
	if err != nil || !runnerElevOK(req.Elevation) || !runnerRunRe.MatchString(req.Run) {
		refuse(http.StatusBadRequest, "need the approval and the run", nil) // not the decoder's words: they can quote the body
		return
	}
	entry["elevation"], entry["run"] = req.Elevation, req.Run
	args := []string{op, "--elevation", req.Elevation, "--device", dt.ID, "--run", req.Run}
	var in []byte
	if op == "input" && req.Void && req.Text == nil && runnerNonceRe.MatchString(req.Ticket) {
		entry["void"] = true
		args = append(args, "--ticket", req.Ticket, "--void")
	} else if op == "input" {
		if req.Void || !runnerNonceRe.MatchString(req.Ticket) || req.Text == nil || !runnerInputOK(*req.Text) {
			refuse(http.StatusBadRequest, "need the ticket of the question and one line of at most 1000 bytes without control characters", map[string]any{"refused": "input-bad"})
			return
		}
		args, in = append(args, "--ticket", req.Ticket), []byte(*req.Text)
	}
	if why != "" {
		refuse(http.StatusForbidden, why, nil)
		return
	}
	res := s.runnerExecIn(runnerLiveTimeout, in, args...)
	clear(in)
	if code := res.str("refused"); res.rc == 3 && runnerRefuseRe.MatchString(code) {
		status := http.StatusForbidden
		if len(code) > 6 && code[:6] == "input-" {
			status = http.StatusConflict
		}
		refuse(status, "tower refused: "+code, map[string]any{"refused": code})
		return
	}
	used, said := res.m["used"].(bool)
	if res.rc != 0 || res.m["ok"] != true || (req.Void && !said) {
		entry["rc"] = res.rc
		refuse(http.StatusBadGateway, "tower gave no clear answer", map[string]any{"unknown": true})
		return
	}
	entry["allowed"] = true
	s.towerLog(entry)
	reply := map[string]any{"ok": true}
	if req.Void {
		reply["used"], reply["part"] = used, res.m["part"] == true
	}
	if first, ok := res.m["first"].(float64); ok && op == "stop" {
		reply["first"] = int64(first)
	}
	writeJSON(w, http.StatusOK, reply)
}

func (s *server) handleRunnerInput(w http.ResponseWriter, r *http.Request) {
	s.runnerLive(w, r, "input")
}
func (s *server) handleRunnerStop(w http.ResponseWriter, r *http.Request) { s.runnerLive(w, r, "stop") }

// withInputRoute adds this server's own word that it has the two routes. The app offers the row only with it: an older server
// would hand an unknown POST to agent-deck, text and all.
func withInputRoute(raw json.RawMessage) any {
	var m map[string]json.RawMessage
	if json.Unmarshal(raw, &m) != nil || m == nil {
		return raw
	}
	m["input_route"] = json.RawMessage("true")
	return m
}
