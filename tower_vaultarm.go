package main

// Run-bang V-2, deck-remote side of the Vault-signed `power` arm (docs/design/run-bang-vault-sign.md
// §2.4, §3.4, §8 V-2). A sequence step tagged `prog` runs from the phone only under an arm of its
// revision: the operator's ed25519 signature, made with transit-ligna/keys/runbang-prog in Vault,
// over tower's canonical run-bang-arm/v2 string. The phone gets a 5-minute sign-only Vault token
// through Forgejo OIDC (role runbang-signer) inside the PWA, signs once and discards the token;
// deck-remote never sees the token, only the signature (public by nature):
//
//   POST /api/rc/tower/run/arm {ask, seq_rev, exp, sig, version?}   authAct + run:prog + prof:power
//        → `run_bang.py seq arm --ask … --via phone --device <token id> --login … --sig … --exp …`;
//        the runner verifies the signature over the current revision with the pinned public key
//        and journals `armed`, or `refused` (rc 3) and nothing is armed. One action-log line:
//        run/arm (armed) or run/arm-refused.
//   GET  /vault/callback?state=&code=   static page (web/vault-callback.html): hands state/code to
//        the PWA in the same tab (sessionStorage, read once) and goes back to the app. No server
//        logic; the code is useless without the client_nonce the PWA holds.
//
// The arm sheet's data comes from `run/verify` (seq block, arm_payload for this device token's id,
// and "arm": armConfig). The Vault origin is --vault-url; empty = no arming from the phone (and
// nothing added to the CSP).

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

// The Vault objects of design §3.3/§4 (rdesmet/vault, applied by the operator 2026-10-22/23).
const (
	vaultOIDCMount = "forgejo-oidc"
	vaultOIDCRole  = "runbang-signer"
	vaultTransit   = "transit-ligna"
	vaultArmKey    = "runbang-prog"
	vaultCallback  = "/vault/callback"
)

var (
	armRevRe = regexp.MustCompile(`^[0-9a-f]{16}$`)
	// tower varm.SIG_RE: vault:v<N>:<base64 of 64 bytes>.
	armSigRe = regexp.MustCompile(`^vault:v([1-9][0-9]{0,5}):[A-Za-z0-9+/]{86}==$`)
)

// vaultCheck is --vault-url reduced to its origin, or "" plus the exact reason it was rejected
// (empty reason = simply unset). Only an https origin with no path, query or credentials is
// accepted: arming is off otherwise and the CSP names no Vault.
func vaultCheck(raw string) (origin, why string) {
	raw = strings.TrimRight(strings.TrimSpace(raw), "/")
	if raw == "" {
		return "", ""
	}
	u, err := url.Parse(raw)
	switch {
	case err != nil:
		var ue *url.Error
		if errors.As(err, &ue) {
			err = ue.Err
		}
		return "", "not a parseable URL: " + err.Error()
	case u.Scheme != "https":
		if u.Scheme == "" || u.Host == "" {
			return "", "not an https URL (no scheme://host: write it as https://<host>)"
		}
		return "", "scheme is " + u.Scheme + ", not https (the PWA cannot call Vault over " + u.Scheme + ")"
	case u.User != nil:
		return "", "has credentials (user:password@) in it: give the bare origin"
	case u.Path != "":
		return "", "has a path (" + u.Path + "): give the bare origin, the PWA adds /v1/…"
	case u.RawQuery != "":
		return "", "has a query string: give the bare origin"
	case u.Fragment != "":
		return "", "has a #fragment: give the bare origin"
	case !cspHostRe.MatchString(u.Host):
		return "", "host " + strconv.Quote(u.Host) + " has characters outside letters, digits, '.', '-' and :port (no wildcards, no spaces)"
	}
	return "https://" + u.Host, ""
}

// vaultOrigin is vaultCheck's origin ("" when unset or rejected).
func vaultOrigin(raw string) string {
	o, _ := vaultCheck(raw)
	return o
}

// shownURL is a configured URL as it may appear on a phone sheet or the version endpoint: it is a
// URL, not a secret, but userinfo and query values are elided in case someone pasted a credential,
// control characters are dropped and the length is capped.
func shownURL(raw string) string {
	raw = strings.TrimSpace(raw)
	if u, err := url.Parse(raw); err == nil {
		if u.User != nil {
			u.User = url.User("***")
		}
		if u.RawQuery != "" {
			u.RawQuery = "…"
		}
		if u.Fragment != "" {
			u.Fragment = "…"
		}
		raw = strings.Replace(u.String(), "%2A%2A%2A@", "***@", 1)
	} else if i := strings.IndexAny(raw, "@?#"); i >= 0 {
		raw = raw[:i] + "…" // unparseable and maybe holding a secret: keep only the head
	}
	raw = strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return -1
		}
		return r
	}, raw)
	if len(raw) > 200 {
		raw = raw[:200] + "…"
	}
	return raw
}

// armRedirectCheck is the OIDC redirect_uri the runbang-signer role allows: the --public-url
// origin's /vault/callback (passkeys.go uses the same origin as the rpId), or "" and why not.
func (s *server) armRedirectCheck() (redirect, why string) {
	raw := strings.TrimRight(strings.TrimSpace(s.cfg.publicURL), "/")
	if raw == "" {
		return "", "--public-url is unset (the OIDC redirect is <public-url>" + vaultCallback + ")"
	}
	u, err := url.Parse(raw)
	switch {
	case err != nil || u.Host == "":
		return "", "--public-url " + strconv.Quote(shownURL(raw)) + " is not a URL with a host (the OIDC redirect is <public-url>" + vaultCallback + ")"
	case u.Scheme != "https" && !(u.Scheme == "http" && u.Hostname() == "localhost"):
		return "", "--public-url " + strconv.Quote(shownURL(raw)) + " is not https (Vault's role allows an https redirect, or http only on localhost)"
	}
	return u.Scheme + "://" + u.Host + vaultCallback, ""
}

func (s *server) armRedirect() string {
	r, _ := s.armRedirectCheck()
	return r
}

// armWhy is the sentence for "arming from the phone is off" with the reason: unset, rejected
// (the value and why), or the --public-url half. "" when arming is configured. Nothing secret.
func (s *server) armWhy() string {
	const off = "arming from the phone is off: "
	vault, vwhy := vaultCheck(s.cfg.vaultURL)
	if vault == "" {
		if strings.TrimSpace(s.cfg.vaultURL) == "" {
			return off + "--vault-url is unset (no --vault-url flag and no DECK_REMOTE_VAULT_URL in the service environment)"
		}
		return off + "--vault-url (DECK_REMOTE_VAULT_URL) is " + strconv.Quote(shownURL(s.cfg.vaultURL)) + ", rejected: " + vwhy
	}
	if _, rwhy := s.armRedirectCheck(); rwhy != "" {
		return off + rwhy
	}
	return ""
}

// armServerConfig is the per-server half of the arm config: what the version endpoint reports
// (tower reads it without the phone) and what the arm sheet starts from. Nothing in it is secret.
func (s *server) armServerConfig() map[string]any {
	out := map[string]any{"enabled": false}
	vault, vwhy := vaultCheck(s.cfg.vaultURL)
	redirect, _ := s.armRedirectCheck()
	switch {
	case strings.TrimSpace(s.cfg.vaultURL) == "":
		out["vault_state"] = "unset"
	case vault == "":
		out["vault_state"], out["vault_url"], out["vault_rejected"] = "rejected", shownURL(s.cfg.vaultURL), vwhy
	default:
		out["vault_state"], out["vault_url"] = "ok", vault
	}
	if why := s.armWhy(); why != "" {
		out["why"] = why
		return out
	}
	out["enabled"] = true
	out["vault"], out["mount"], out["role"], out["redirect"] = vault, vaultOIDCMount, vaultOIDCRole, redirect
	out["transit"], out["key"] = vaultTransit, vaultArmKey
	return out
}

// armConfig is what the arm sheet needs to run the Vault flow, and whether this token may arm.
func (s *server) armConfig(dt deviceToken) map[string]any {
	out := s.armServerConfig()
	out["can"] = dt.hasCap("run:prog") && dt.hasCap("prof:power")
	if out["can"] == false {
		out["can_why"] = "device token " + dt.Name + " needs run:prog and prof:power to arm (minted on the laptop)"
	}
	return out
}

type towerArmReq struct {
	Ask     string `json:"ask"`
	SeqRev  string `json:"seq_rev"`
	Exp     int64  `json:"exp"`
	Sig     string `json:"sig"`
	Version string `json:"version,omitempty"`
}

// POST /api/rc/tower/run/arm — see the file comment. Gated by authAct.
func (s *server) handleTowerRunArm(w http.ResponseWriter, r *http.Request) {
	entry := map[string]any{"action": "run/arm-refused", "login": tsLogin(r), "allowed": false}
	refuse := func(code int, reason string, extra map[string]any) {
		entry["reason"], entry["code"] = reason, code
		s.towerLog(entry)
		body := map[string]any{"error": reason}
		for k, v := range extra {
			body[k] = v
		}
		writeJSON(w, code, body)
	}
	dt, ok := s.tokens.find(bearerHeaderOnly(r))
	entry["device"], entry["device_id"] = dt.Name, dt.ID
	var req towerArmReq
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&req); err != nil {
		refuse(http.StatusBadRequest, "bad json", nil)
		return
	}
	req.Ask = strings.TrimSpace(req.Ask)
	entry["ask"], entry["seq_rev"], entry["exp"] = req.Ask, req.SeqRev, req.Exp
	if m := armSigRe.FindStringSubmatch(req.Sig); m != nil {
		entry["version"], entry["sig8"] = m[1], req.Sig[len("vault:v"+m[1]+":"):][:8]
	}
	switch {
	case !ok:
		refuse(http.StatusForbidden, "device token required", nil)
		return
	case !dt.hasCap("run:prog") || !dt.hasCap("prof:power"):
		refuse(http.StatusForbidden, "device token "+dt.Name+" needs run:prog and prof:power to arm", nil)
		return
	}
	if cfg := s.armConfig(dt); cfg["enabled"] != true {
		refuse(http.StatusConflict, cfg["why"].(string), nil)
		return
	}
	m := armSigRe.FindStringSubmatch(req.Sig)
	if req.Ask == "" || len(req.Ask) > 200 || strings.HasPrefix(req.Ask, "-") || !armRevRe.MatchString(req.SeqRev) || req.Exp <= 0 || m == nil ||
		(req.Version != "" && req.Version != m[1]) {
		refuse(http.StatusBadRequest, "need ask, seq_rev (16 hex), exp (unix s) and sig (vault:v<N>:<base64 of 64 bytes>)", nil)
		return
	}
	s.towerActMu.Lock()
	defer s.towerActMu.Unlock()
	// The rev the sheet showed must still be the ask's signed revision: a patch since then moved it
	// and the runner would call the signature tampered. Saying so here is the useful message.
	v, err := s.runVerify(req.Ask, dt.ID)
	if err != nil {
		refuse(http.StatusBadGateway, err.Error(), nil)
		return
	}
	var sq struct {
		Rev string `json:"rev"`
	}
	if len(v.Seq) == 0 || json.Unmarshal(v.Seq, &sq) != nil {
		refuse(http.StatusNotFound, "not a sequence ask: nothing to arm", nil)
		return
	}
	if sq.Rev != req.SeqRev {
		refuse(http.StatusConflict, "the sequence was patched since the sheet loaded (rev "+sq.Rev+"): reload and arm again", map[string]any{"stale": true})
		return
	}
	rc, out := s.runBang(s.runBangArgv("seq", "arm", "--ask", req.Ask, "--via", "phone", "--device", dt.ID, "--login", tsLogin(r),
		"--sig", req.Sig, "--exp", strconv.FormatInt(req.Exp, 10)))
	var res struct {
		ID      string `json:"id"`
		Armed   bool   `json:"armed"`
		SeqRev  string `json:"seq_rev"`
		Exp     int64  `json:"exp"`
		Version string `json:"version"`
		Refused string `json:"refused"`
		Hint    string `json:"hint"`
		Error   string `json:"error"`
	}
	_ = json.Unmarshal([]byte(lastLine(out)), &res)
	entry["id"] = res.ID
	switch {
	case rc == 0 && res.Armed && res.ID != "":
		entry["action"], entry["allowed"], entry["outcome"] = "run/arm", true, "armed"
		s.towerLog(entry)
		s.towerM.invalidate()
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "id": res.ID, "seq_rev": res.SeqRev, "exp": res.Exp, "version": res.Version})
	case rc == 3:
		entry["outcome"], entry["refused"] = "runner-refused", res.Refused
		refuse(http.StatusForbidden, "runner refused the arm: "+res.Refused, map[string]any{"refused": res.Refused, "hint": res.Hint, "id": res.ID})
	case rc == 2:
		entry["rc"] = rc
		refuse(http.StatusBadRequest, "run_bang.py seq arm: "+oneLineGo(res.Error, 160), nil)
	default:
		entry["rc"] = rc
		refuse(http.StatusBadGateway, fmt.Sprintf("run_bang.py seq arm rc=%d: %s", rc, oneLineGo(res.Error+" "+out, 160)), map[string]any{"unknown": true})
	}
}

// GET /vault/callback — the OIDC redirect target: the static callback page, never cached, and
// sending no Referer (the URL carries the one-time code).
func (s *server) handleVaultCallback(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Referrer-Policy", "no-referrer")
	http.ServeFile(w, r, filepath.Join(s.cfg.webDir, "vault-callback.html"))
}
