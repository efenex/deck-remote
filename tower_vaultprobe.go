package main

// Vault reachability probe for the arm flow, readable without the phone:
//
//	GET /api/rc/version?probe=1  →  arm.probe = {ok, error?, health?, auth_url?, cors?, checked_at}
//
// It does what the PWA's first two Vault calls do, with NO credentials (the arm sheet's later
// calls, oidc/callback and transit sign, need the operator's login and are never made here):
//
//	GET  <vault>/v1/sys/health            up, initialised, unsealed
//	POST <vault>/v1/auth/forgejo-oidc/oidc/auth_url {role, redirect_uri, client_nonce}
//	                                      the OIDC mount, role runbang-signer and the redirect are
//	                                      configured; sent with Origin: <public-url origin> so the
//	                                      Access-Control-Allow-Origin answer is the CORS check
//	                                      (Safari shows a CORS rejection only as a generic TypeError)
//
// Results are cached for vaultProbeTTL so a poller cannot hammer Vault. Errors carry the HTTP
// status and Vault's own error text (never a token: none is sent or received).

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"
)

const vaultProbeTTL = 30 * time.Second

type vaultProbeCache struct {
	mu     sync.Mutex
	at     time.Time
	origin string
	redir  string
	res    map[string]any
}

func (s *server) vaultClient() *http.Client {
	if s.vaultHTTP != nil {
		return s.vaultHTTP
	}
	return &http.Client{Timeout: 5 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
}

// vaultErrText is Vault's {"errors":[…]} joined and capped, or a body excerpt.
func vaultErrText(body []byte) string {
	var e struct {
		Errors []string `json:"errors"`
	}
	if json.Unmarshal(body, &e) == nil && len(e.Errors) > 0 {
		return oneLineGo(strings.Join(e.Errors, "; "), 200)
	}
	return oneLineGo(string(body), 120)
}

func (s *server) probeVault(ctx context.Context) map[string]any {
	origin, _ := vaultCheck(s.cfg.vaultURL)
	redirect, _ := s.armRedirectCheck()
	if origin == "" {
		return map[string]any{"ok": false, "skipped": "--vault-url is " + map[bool]string{true: "unset", false: "rejected"}[strings.TrimSpace(s.cfg.vaultURL) == ""]}
	}
	c := &s.vaultProbe
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.at.IsZero() && time.Since(c.at) < vaultProbeTTL && c.origin == origin && c.redir == redirect {
		return c.res
	}
	res := s.runVaultProbe(ctx, origin, redirect)
	res["checked_at"] = time.Now().UTC().Format(time.RFC3339)
	c.at, c.origin, c.redir, c.res = time.Now(), origin, redirect, res
	return res
}

func (s *server) runVaultProbe(ctx context.Context, origin, redirect string) map[string]any {
	res := map[string]any{"ok": false, "vault": origin}
	cl := s.vaultClient()
	do := func(method, path string, body io.Reader, hdr map[string]string) (*http.Response, []byte, error) {
		req, err := http.NewRequestWithContext(ctx, method, origin+path, body)
		if err != nil {
			return nil, nil, err
		}
		for k, v := range hdr {
			req.Header.Set(k, v)
		}
		resp, err := cl.Do(req)
		if err != nil {
			return nil, nil, err
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 8192))
		return resp, b, nil
	}

	resp, b, err := do("GET", "/v1/sys/health?standbyok=true&sealedcode=200&uninitcode=200", nil, nil)
	if err != nil {
		res["error"] = "Vault unreachable from deck-remote's host: " + oneLineGo(err.Error(), 200)
		return res
	}
	var h struct {
		Initialized bool `json:"initialized"`
		Sealed      bool `json:"sealed"`
	}
	_ = json.Unmarshal(b, &h)
	res["health"] = map[string]any{"status": resp.StatusCode, "initialized": h.Initialized, "sealed": h.Sealed}
	switch {
	case resp.StatusCode != 200:
		res["error"] = fmt.Sprintf("Vault health: HTTP %d (%s)", resp.StatusCode, vaultErrText(b))
		return res
	case h.Sealed:
		res["error"] = "Vault is sealed: unseal it first"
		return res
	case !h.Initialized:
		res["error"] = "Vault is not initialised"
		return res
	}
	if redirect == "" {
		res["error"] = "--public-url not usable, so the OIDC redirect is unknown: auth_url not checked"
		return res
	}

	nonce := make([]byte, 12)
	_, _ = rand.Read(nonce)
	body, _ := json.Marshal(map[string]string{"role": vaultOIDCRole, "redirect_uri": redirect, "client_nonce": hex.EncodeToString(nonce)})
	pageOrigin := strings.TrimSuffix(redirect, vaultCallback)
	resp, b, err = do("POST", "/v1/auth/"+vaultOIDCMount+"/oidc/auth_url", strings.NewReader(string(body)),
		map[string]string{"Content-Type": "application/json", "X-Vault-Request": "true", "Origin": pageOrigin})
	if err != nil {
		res["error"] = "Vault auth_url: " + oneLineGo(err.Error(), 200)
		return res
	}
	var a struct {
		Data struct {
			AuthURL string `json:"auth_url"`
		} `json:"data"`
	}
	_ = json.Unmarshal(b, &a)
	acao := resp.Header.Get("Access-Control-Allow-Origin")
	res["auth_url"] = map[string]any{"status": resp.StatusCode, "has_auth_url": strings.HasPrefix(a.Data.AuthURL, "https://")}
	res["cors"] = map[string]any{"page_origin": pageOrigin, "allow_origin": acao, "allowed": acao == pageOrigin || acao == "*"}
	switch {
	case resp.StatusCode != 200:
		res["error"] = fmt.Sprintf("Vault auth_url (mount %s, role %s, redirect %s): HTTP %d (%s)", vaultOIDCMount, vaultOIDCRole, redirect, resp.StatusCode, vaultErrText(b))
	case !strings.HasPrefix(a.Data.AuthURL, "https://"):
		res["error"] = "Vault auth_url returned no https URL: is the redirect " + redirect + " in role " + vaultOIDCRole + "'s allowed_redirect_uris?"
	case acao != pageOrigin && acao != "*":
		res["error"] = "Vault answers but sends no CORS allow for the page origin " + pageOrigin + " (Access-Control-Allow-Origin: " + strings.TrimSpace(acao) + "): the phone's fetch fails with a generic TypeError. Add it to Vault's allowed_origins (sys/config/cors)."
	default:
		res["ok"] = true
	}
	return res
}
