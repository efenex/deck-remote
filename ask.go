package main

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// maxTurn bounds how long a single agent turn may run before we give up waiting.
const maxTurn = 60 * time.Minute

// sessionQueues serializes work per session so two concurrent /ask calls never
// interleave keystrokes into the same tmux composer. Each session id gets one
// goroutine draining a FIFO channel.
type sessionQueues struct {
	mu sync.Mutex
	q  map[string]chan func()
}

func newSessionQueues() *sessionQueues {
	return &sessionQueues{q: make(map[string]chan func())}
}

// submit enqueues fn for serial execution on the session's queue. Returns false
// if the queue is full (caller should report busy).
func (sq *sessionQueues) submit(id string, fn func()) bool {
	sq.mu.Lock()
	ch, ok := sq.q[id]
	if !ok {
		ch = make(chan func(), 32)
		sq.q[id] = ch
		go func() {
			for f := range ch {
				f()
			}
		}()
	}
	sq.mu.Unlock()
	select {
	case ch <- fn:
		return true
	default:
		return false
	}
}

var reqCounter atomic.Uint64

func newRequestID() string {
	return fmt.Sprintf("req-%d-%d", time.Now().UnixNano(), reqCounter.Add(1))
}

type askRequest struct {
	SessionID string `json:"sessionId"`
	Text      string `json:"text"`
	// Profile optionally scopes the turn to a non-default agent-deck profile
	// (matches the ?profile= override on the GET surface). Empty = cfg.profile.
	Profile string `json:"profile"`
	// Delivery controls Codex while it is busy: auto (default) queues with Tab,
	// queue explicitly queues, and steer injects into the current turn with Enter.
	Delivery string `json:"delivery"`
	// RequestID is made by the phone, one per message: when the answer to a send is lost, the same
	// id asks again without sending twice (phonelog.go claim).
	RequestID string `json:"requestId"`
}

var askRequestIDRE = regexp.MustCompile(`^req-[A-Za-z0-9-]{8,64}$`)

// POST /api/rc/ask {sessionId, text} — inject a prompt and deliver the reply
// asynchronously over SSE. Returns immediately with a requestId; a "reply"
// event (matching requestId) follows when the turn completes.
func (s *server) handleAsk(w http.ResponseWriter, r *http.Request) {
	s.ask(w, r, false)
}

// POST /api/rc/slash {sessionId, text} — same as ask but the text is a slash
// command (must start with '/'). Reuses the CLI's slash-readiness gate.
func (s *server) handleSlash(w http.ResponseWriter, r *http.Request) {
	s.ask(w, r, true)
}

func (s *server) ask(w http.ResponseWriter, r *http.Request, slash bool) {
	if strings.HasPrefix(r.Header.Get("Content-Type"), "multipart/form-data") {
		if slash {
			httpError(w, http.StatusBadRequest, "photos cannot accompany slash commands")
			return
		}
		s.askPhotos(w, r)
		return
	}
	var req askRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		httpError(w, http.StatusBadRequest, "invalid body")
		return
	}
	req.SessionID = strings.TrimSpace(req.SessionID)
	req.Text = strings.TrimSpace(req.Text)
	req.Profile = strings.TrimSpace(req.Profile)
	req.Delivery = strings.ToLower(strings.TrimSpace(req.Delivery))
	if req.SessionID == "" || req.Text == "" {
		httpError(w, http.StatusBadRequest, "sessionId and text required")
		return
	}
	if slash && !strings.HasPrefix(req.Text, "/") {
		req.Text = "/" + req.Text
	}
	if req.Delivery == "" {
		req.Delivery = "auto"
	}
	if req.Delivery != "auto" && req.Delivery != "queue" && req.Delivery != "steer" {
		httpError(w, http.StatusBadRequest, "delivery must be auto, queue, or steer")
		return
	}

	// Resolve to a concrete session id and reject unknown sessions early.
	rctx, cancel := cliCtx(withProfile(r.Context(), req.Profile), 10*time.Second)
	se, err := s.findSession(rctx, req.SessionID)
	if err == nil && snapshotHarness(se.Tool) { // these get keys from here; agent-deck looks up the others itself
		se, err = s.findSessionNow(rctx, req.SessionID)
	}
	cancel()
	if err != nil {
		httpError(w, http.StatusNotFound, err.Error())
		return
	}
	if req.Delivery == "steer" && !snapshotHarness(se.Tool) {
		httpError(w, http.StatusBadRequest, "steer delivery is unsupported for this harness")
		return
	}
	reqID := req.RequestID
	if reqID == "" {
		reqID = newRequestID()
	} else if !askRequestIDRE.MatchString(reqID) {
		httpError(w, http.StatusBadRequest, "invalid requestId")
		return
	}
	if prior, known := s.phones.claim(reqID, se.ID, req.Text); known {
		if prior == nil {
			httpError(w, http.StatusConflict, "this requestId belongs to another message")
			return
		}
		prior["status"], prior["repeat"] = prior["state"], true
		writeJSON(w, http.StatusAccepted, prior)
		return
	}
	if snapshotHarness(se.Tool) {
		s.handleCodexAsk(w, r, se, req, reqID, slash)
		return
	}

	run := s.runTurn
	if slash {
		run = s.runSlash
	}
	// CRITICAL: runTurn/runSlash build their OWN detached context.Background();
	// capture req.Profile here so the background turn runs against the same
	// profile the resolve used (else a multi-minute turn silently hits default).
	prof := req.Profile
	queued := s.queue.submit(se.ID, func() { run(se, req.Text, reqID, prof) })
	if !queued {
		s.phones.forget(reqID)
		httpError(w, http.StatusTooManyRequests, "session busy: queue full")
		return
	}

	s.hub.publish(map[string]any{
		"type": "ask-state", "state": "sent",
		"requestId": reqID, "sessionId": se.ID, "text": req.Text, "slash": slash,
		"handover": true, "ts": time.Now().Unix(), // accepted here, not yet with agent-deck
	})
	writeJSON(w, http.StatusAccepted, map[string]any{"requestId": reqID, "sessionId": se.ID, "status": "sent"})
}

type codexDeliveryOutcome struct {
	result deliveryResult
	snap   harnessSnapshot
	err    error
}

func (s *server) handleCodexAsk(w http.ResponseWriter, r *http.Request, se sessionInfo, req askRequest, reqID string, slash bool) {
	done := make(chan codexDeliveryOutcome, 1)
	prof := req.Profile
	deliveryCtx, deliveryCancel := context.WithTimeout(withProfile(context.Background(), prof), 20*time.Second)
	queued := s.queue.submit(se.ID, func() {
		defer deliveryCancel()
		adapter := s.adapterFor(se)
		snap, err := s.snapshot(deliveryCtx, se, "", false)
		if err != nil || snap.DegradedReason != "" {
			if err == nil {
				err = fmt.Errorf("%s", snap.DegradedReason)
			}
			done <- codexDeliveryOutcome{snap: snap, err: err}
			return
		}
		pane, paneErr := s.sessionPane(deliveryCtx, se.ID)
		if paneErr != nil {
			done <- codexDeliveryOutcome{snap: snap, err: fmt.Errorf("could not read live pane: %w", paneErr)}
			return
		}
		result, err := adapter.Deliver(deliveryCtx, se, req.Text, req.Delivery, pane, true)
		done <- codexDeliveryOutcome{result: result, snap: snap, err: err}
	})
	if !queued {
		deliveryCancel()
		s.phones.forget(reqID)
		httpError(w, http.StatusTooManyRequests, "session busy: queue full")
		return
	}
	failed := func(err error) map[string]any {
		state := "failed"
		if sendUnknown(err) {
			state = "unconfirmed"
		}
		return map[string]any{
			"type": "ask-state", "state": state, "requestId": reqID, "sessionId": se.ID,
			"error": err.Error(), "retryable": true, "ts": time.Now().Unix(),
		}
	}
	select {
	case <-r.Context().Done():
		// The phone stopped waiting; the delivery goes on and says by event how it ended.
		go func() {
			if outcome := <-done; outcome.err != nil {
				s.hub.publish(failed(outcome.err))
			} else {
				s.codexDelivered(se, req, reqID, slash, outcome)
			}
		}()
		httpUnknown(w, http.StatusRequestTimeout, "delivery timed out")
	case outcome := <-done:
		if outcome.err != nil {
			s.phones.tap(failed(outcome.err)) // this answer tells the phone; keep it for a repeat
			writeJSON(w, http.StatusConflict, map[string]any{"error": outcome.err.Error(), "unknown": sendUnknown(outcome.err)})
			return
		}
		s.codexDelivered(se, req, reqID, slash, outcome)
		writeJSON(w, http.StatusAccepted, map[string]any{
			"requestId": reqID, "sessionId": se.ID, "status": outcome.result.State,
		})
	}
}

func (s *server) codexDelivered(se sessionInfo, req askRequest, reqID string, slash bool, outcome codexDeliveryOutcome) {
	state := outcome.result.State
	s.hub.publish(map[string]any{
		"type": "ask-state", "state": state, "requestId": reqID,
		"sessionId": se.ID, "text": req.Text, "slash": slash, "ts": time.Now().Unix(),
	})
	if slash {
		s.hub.publish(map[string]any{
			"type": "slash-result", "requestId": reqID, "sessionId": se.ID,
			"command": req.Text, "ok": true, "state": state, "ts": time.Now().Unix(),
		})
	} else {
		s.codexReqs.add(se.ID, codexPendingRequest{
			RequestID: reqID, Text: req.Text, Baseline: outcome.snap.Sequence,
		})
	}
}

// runTurn hands the prompt to agent-deck's durable send queue and returns at
// once (see askqueue.go), so the per-session worker is never held for a turn.
// agent-deck delivers queued sends in order, at most once, when the composer
// can take them (Claude queues a mid-turn send natively and runs it after the
// current turn); sendTracker follows each one and publishes
// queued/delivering/delivered/failed. The reply reaches the PWA through the
// watcher reply-settle push and the transcript reconcile, not a per-ask event.
func (s *server) runTurn(se sessionInfo, text, reqID, prof string) {
	ctx, cancel := context.WithTimeout(withProfile(context.Background(), prof), 30*time.Second)
	defer cancel()
	rec, err := s.enqueueSend(ctx, se.ID, text)
	if err != nil {
		log.Printf("ask: runTurn ENQUEUE ERROR session=%s req=%s: %v", se.ID, reqID, err)
		if rec.SendID != "" && rec.State != "" {
			s.trackSend(&trackedSend{RequestID: reqID, SessionID: se.ID, SendID: rec.SendID, Profile: prof}, rec)
		} else {
			s.publishAskFailed(se, reqID, err)
		}
		return
	}
	log.Printf("ask: runTurn QUEUED session=%s req=%s send=%s text=%q", se.ID, reqID, rec.SendID, text)
	s.trackSend(&trackedSend{RequestID: reqID, SessionID: se.ID, SendID: rec.SendID, Profile: prof}, rec)
}

// printingSlashes are slash commands that render output INTO the pane (rather
// than just acting, like /clear). For these we capture the pane after a short
// settle and return the (ANSI-stripped) text so the PWA can show it. Keep this
// conservative: an unknown slash is treated as non-printing.
var printingSlashes = map[string]bool{
	"/context": true,
	"/cost":    true,
	"/status":  true,
	"/model":   true,
	"/help":    true,
}

// slashCaptureSettle is how long we wait after sending a printing slash before
// snapshotting the pane, giving the TUI time to render the output.
const slashCaptureSettle = 1200 * time.Millisecond

// isPrintingSlash reports whether text (a slash command line) is in the
// printing allowlist. It matches on the first whitespace-delimited token so
// "/model sonnet" still resolves to "/model".
func isPrintingSlash(text string) bool {
	cmd := strings.TrimSpace(text)
	if i := strings.IndexAny(cmd, " \t"); i >= 0 {
		cmd = cmd[:i]
	}
	return printingSlashes[strings.ToLower(cmd)]
}

// runSlash delivers a slash command (e.g. /clear, /compact) using the CLI's
// DEFAULT send mode — NOT --wait and NOT --no-wait. Default mode runs the
// readiness + slash-registration gate (#966) then sends, and returns WITHOUT
// waiting for a reply: slash commands produce no assistant message (and /clear
// even starts a fresh session), so --wait would return a stale/wrong reply.
// --no-wait would skip the gate and risk the slash being dropped.
//
// For printing slashes (/context, /cost, …) the output lands in the pane rather
// than as an assistant message, so after sending we capture the pane and attach
// the diff text to the slash-result event.
func (s *server) runSlash(se sessionInfo, text, reqID, prof string) {
	ctx, cancel := context.WithTimeout(withProfile(context.Background(), prof), 90*time.Second)
	defer cancel()
	log.Printf("slash: START session=%s req=%s cmd=%q", se.ID, reqID, text)

	// Snapshot the pane BEFORE sending so we can tell whether a printing slash
	// actually changed the screen (and only return text if it did).
	printing := isPrintingSlash(text)
	var before string
	if printing {
		if p, perr := s.sessionPane(ctx, se.ID); perr == nil {
			before = stripANSI(p)
		}
	}

	// --timeout bounds the readiness/gate wait (a busy session); default mode
	// (no --wait/--no-wait) gates + sends, then prints "Sent message" and
	// returns. Deliberately NOT --json: since agent-deck v1.16.17 a bare
	// --json send is a durable background queue that returns "queued" before
	// anything is typed, so "sent" would be a lie and the pane capture below
	// would run before the command did.
	_, err := s.adeckIn(ctx, []byte(text), sendArgs(se.ID, "--timeout", "30s")...)
	if err != nil {
		log.Printf("slash: ERROR session=%s req=%s: %v", se.ID, reqID, err)
		ev := map[string]any{
			"type": "slash-result", "requestId": reqID, "sessionId": se.ID,
			"command": text, "error": err.Error(), "ts": time.Now().Unix(),
		}
		for k, v := range sendErrorFields(err) {
			ev[k] = v
		}
		s.hub.publish(ev)
		return
	}

	event := map[string]any{
		"type": "slash-result", "requestId": reqID, "sessionId": se.ID,
		"command": text, "ok": true, "ts": time.Now().Unix(),
	}
	if printing {
		if out := s.captureSlashOutput(ctx, se.ID, before); out != "" {
			event["output"] = out
		}
	}
	log.Printf("slash: OK session=%s req=%s cmd=%q", se.ID, reqID, text)
	s.hub.publish(event)
}

// captureSlashOutput waits a short settle then snapshots the pane, returning the
// ANSI-stripped capture only when it differs from `before` (so we never echo a
// stale/unchanged screen). Empty string means "nothing new to show".
func (s *server) captureSlashOutput(ctx context.Context, id, before string) string {
	select {
	case <-ctx.Done():
		return ""
	case <-time.After(slashCaptureSettle):
	}
	raw, err := s.sessionPane(ctx, id)
	if err != nil {
		return ""
	}
	after := strings.TrimRight(stripANSI(raw), "\n")
	if after == "" || strings.TrimRight(before, "\n") == after {
		return "" // pane did not change — be conservative, return nothing
	}
	return after
}
