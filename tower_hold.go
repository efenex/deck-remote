package main

import (
	"fmt"
	"net/http"
	"strings"
	"time"
	"unicode"
)

// feedMaxAge: tower rewrites the feed at least every few minutes while its watch runs. An older
// one may miss a hold, so nothing is started on it.
const feedMaxAge = 15 * time.Minute

// An ask may carry `hold` (why the step should wait) and `hold_label` ("until 13:25"), set by
// tower's overview.py; only tower clears it, a time that has passed does not. A reply button and
// every way of starting a line from the phone then ask once more: the request must carry
// `hold_ok`, the very text of the hold the operator confirmed. The check is here, not only in
// the page, so a page drawn before the hold, or an older cached one, cannot start on one tap.

type askHold struct{ why, label string }

// holdOf reads the hold of one feed ask; why is "" when there is none.
func holdOf(ask map[string]any) askHold {
	var h askHold
	switch v := ask["hold"].(type) {
	case nil:
		return h
	case string:
		if strings.TrimSpace(v) == "" {
			return h
		}
		h.why = v
	case bool:
		if !v {
			return h
		}
		h.why = "no reason given"
	default:
		h.why = "no reason given"
	}
	h.label, _ = ask["hold_label"].(string)
	return h
}

// findHold is the hold of the first ask in the feed that match accepts and that is on hold. A
// server without a feed has no holds; a feed that cannot be read is an error, never "no hold".
func (s *server) findHold(match func(id string) bool) (askHold, error) {
	if s.tower == nil {
		return askHold{}, nil
	}
	doc, _, _, err := s.tower.load()
	if err != nil {
		return askHold{}, err
	}
	for _, key := range []string{"waiting", "waiting_folded"} {
		items, _ := doc[key].([]any)
		for _, it := range items {
			m, _ := it.(map[string]any)
			if m == nil {
				continue
			}
			if id, _ := m["id"].(string); match(id) {
				if h := holdOf(m); h.why != "" {
					return h, nil
				}
			}
		}
	}
	return askHold{}, nil
}

// elevationAsk reports whether a runner elevation id belongs to the ask: tower's elev.py makes
// "<ask, unsafe characters as _, 96 at most>:elev:<rev>:<stamp>".
func elevationAsk(elevation, ask string) bool {
	safe := []rune(strings.Map(func(r rune) rune {
		if r < unicode.MaxASCII && (unicode.IsLetter(r) || unicode.IsDigit(r) || strings.ContainsRune("._-", r)) {
			return r
		}
		return '_'
	}, ask))
	if len(safe) > 96 {
		safe = safe[:96]
	}
	return ask != "" && strings.HasPrefix(elevation, string(safe)+":elev:")
}

// startRefusal is holdRefusal for what starts a line, a runner or a step: there the feed must also
// be recent. confirmed is the hold text the operator confirmed, "" when there was no hold; it goes
// into the action log.
func (s *server) startRefusal(match func(id string) bool, holdOK string) (code int, why string, extra map[string]any, confirmed string) {
	if s.tower != nil {
		// an unreadable feed is holdRefusal's to answer
		if doc, _, _, err := s.tower.load(); err == nil {
			made, _ := doc["generated_at"].(string)
			at, err := time.Parse(time.RFC3339, made)
			stale := ""
			switch age := time.Since(at); {
			case err != nil:
				stale = "the overview does not say when it was made"
			case age > feedMaxAge:
				stale = fmt.Sprintf("the overview is %d min old (limit %d)", int(age.Minutes()), int(feedMaxAge.Minutes()))
			}
			if stale != "" {
				return http.StatusBadGateway, "cannot check for HOLD, " + stale + ": nothing was started", map[string]any{"code": "feed_stale"}, ""
			}
		}
	}
	code, why, extra = s.holdRefusal(match, holdOK)
	if code == 0 && holdOK != "" {
		if h, err := s.findHold(match); err == nil && h.why == holdOK {
			confirmed = h.why
		}
	}
	return code, why, extra, confirmed
}

// holdRefusal is the answer to a start or button reply on a held ask that was not confirmed
// with this hold's text; code 0 means go on.
func (s *server) holdRefusal(match func(id string) bool, holdOK string) (int, string, map[string]any) {
	h, err := s.findHold(match)
	if err != nil {
		return http.StatusBadGateway, "cannot check for HOLD, the overview is unreadable: nothing was started or sent", map[string]any{}
	}
	if h.why == "" || holdOK == h.why {
		return 0, "", nil
	}
	msg := "on HOLD: " + h.why
	if h.label != "" {
		msg += " (" + h.label + ")"
	}
	return http.StatusConflict, msg + ": nothing was started or sent", map[string]any{"code": "ask_held", "hold": h.why, "hold_label": h.label}
}

func isAsk(ask string) func(string) bool { return func(id string) bool { return id == ask } }
