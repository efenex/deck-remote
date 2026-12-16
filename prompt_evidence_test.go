package main

import (
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestPromptOpenCodeListProof(t *testing.T) {
	for _, mode := range []string{"missing-data", "null-data", "missing-id", "other-session", "empty-lists"} {
		t.Run(mode, func(t *testing.T) {
			r, _ := confirmRig(t, "opencode")
			oc := fakeOpencode{sessions: []ocSession{mkOcSession("ses_b", r.se.Path, time.Unix(100, 0))}, perms: []ocPermission{{ID: "first", Action: "shell"}}}
			h := oc.handler(t)
			r.s.oc.http.Transport = fixtureTransport{h}
			r.sweep()
			if len(r.cards()) != 1 || r.cards()[0].AttentionID != "first" {
				t.Fatal("missing permission")
			}
			oc.perms = nil
			if mode == "other-session" {
				r.s.lists.m[r.s.cfg.profile].sessions[0].OpenCodeSessionID = "ses_other"
			}
			body := map[string]string{"missing-data": `{}`, "null-data": `{"data":null}`, "missing-id": `{"data":[{}]}`}[mode]
			if body != "" {
				r.s.oc.http.Transport = fixtureTransport{http.HandlerFunc(func(w http.ResponseWriter, q *http.Request) {
					if strings.HasSuffix(q.URL.Path, "/form") {
						w.Write([]byte(body))
						return
					}
					h.ServeHTTP(w, q)
				})}
			}
			p := r.probe()
			if body != "" && !p.Unavailable {
				t.Error("malformed listing is not a verdict")
			}
			if (r.cards()[0].ResolvedObs != 0) != (mode == "empty-lists") {
				t.Fatal("only complete lists for the same service session can prove absence")
			}
		})
	}
}

func TestPromptPartialAfterComposer(t *testing.T) {
	for _, tail := range []string{" Bash command\n   echo text", " Edit file\n file.txt", " ❯ 1.", " ←  ☐ Gates  ✔ Submit  →", "   1. Yes"} {
		if claudeIdle(composer(t) + "\n" + tail) {
			t.Errorf("stale composer above %q", tail)
		}
	}
}

func TestPromptFrameQuotedSelector(t *testing.T) {
	const suffix = "\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n Esc to cancel"
	if promptFrame(" Bash command\n   ❯ 1. example"+suffix) == promptFrame(" Bash command\n     1. example"+suffix) {
		t.Error("quoted command row mistaken for selector")
	}
}

func TestPromptCounterCorruptCard(t *testing.T) {
	r, _ := confirmRig(t, "claude")
	r.show(claudeDialog)
	r.s.push.notifs[0].Obs = 8589934590 << obsBits
	r.s.attn = newAttentionCache()
	now := time.Now()
	if err := r.s.initAttention(r.se.Path, now); err != nil {
		t.Fatal(err)
	}
	if r.row().AttentionObs > r.s.attn.obs {
		t.Error("corrupt card poisons row ordering")
	}
	r.s.lists.m[r.s.cfg.profile].sessions[0].Status = "stopped"
	r.write("names", "")
	r.sweep()
	r.sweep()
	if r.cards()[0].ResolvedObs == 0 {
		t.Error("corrupt card vetoes death forever")
	}
}
