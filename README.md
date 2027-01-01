# deck-remote

A private, phone-friendly **structured** remote-control for AI coding sessions
managed by [agent-deck](https://github.com/asheshgoplani/agent-deck), reached over
[Tailscale](https://tailscale.com). It is *not* a terminal — it's a one-handed
control surface: a session dashboard that leads with each agent's **real last
reply**, send-a-prompt → get-the-reply (async), slash commands, a **guarded**
permission/question handling, **live "what's it doing now"** (commentary + current
tool / subagents), queue/steer/interrupt controls, and push notifications.

It is **no-fork and CLI-first**: deck-remote shells the stock `agent-deck` CLI
(`list`, `session output|send|send-keys`, `capture-pane`) — it needs no patched
agent-deck and no long-running agent-deck web server. You stay on the
auto-updating stock binary.

> Status: early v0. Claude and stable Codex 0.143, 0.144 and 0.164 patch releases
> are structured harnesses. Unverified Codex versions show recognized history read-only
> with an explanation; structured controls remain disabled. Other/custom harnesses
> use the terminal. See [rollout compatibility](docs/design/codex-0164.md).

## Why
Driving a coding agent from your phone usually means either a cloud relay (not
private) or a full terminal (miserable on a phone — broken resize, on-screen
keyboard covers half the screen). deck-remote gives a structured, private
alternative over your own tailnet.

## Version check (server vs web)

The binary only changes on rebuild, but `web/` is served live from a git checkout, so the two can drift.
Build with `make build` (stamps `main.buildSHA` / `buildAt` / `buildDirty` via `-ldflags`; a plain `go build`
falls back to the VCS info Go embeds). `GET /api/rc/version` (read token) returns:

```json
{"server_sha":"9d03c95","server_dirty":false,"built_at":"2026-10-19T17:59:12Z",
 "web_sha":"9d03c95","web_dirty":false,"web_dir":"/…/deck-remote/web","match":true}
```

`web_sha` is HEAD of the git checkout containing `--web` (short, 7 chars), `web_dirty` is true when that
directory has uncommitted changes (cached 30 s). `match` is false when both SHAs are known and differ; unknown
SHAs (no git, no stamp) never count as a mismatch. Any commit changes the SHA, so a docs-only commit also
reads as a mismatch until the next rebuild. The PWA checks on load, on resume and every 5 min and shows a
dismissible banner: "server <sha> ≠ web <sha>: rebuild + restart needed (server built …)" and/or "web has
uncommitted changes". Poll it from tower with `curl -s -H "Authorization: Bearer $TOKEN" …/api/rc/version`
and compare `match`.

## Architecture
```
 phone PWA ──HTTPS (tailscale serve)──> deck-remote (loopback :8781)
   (installed to Home Screen)             ├─ /api/rc/{sessions,reply,history,activity,attention,ask,slash,interrupt,events,push/*}
   same-origin → service worker + push    │     → shells the stock agent-deck CLI
                                          └─ optional reverse-proxy → an agent-deck web server
                                                (terminal escape-hatch; degrades if none running)
```
- **Single same-origin host** (required for the service worker + Web Push):
  front deck-remote with `tailscale serve` for HTTPS on your `*.ts.net` name.
- **Security boundary = network ACL + one bearer token.** Bind deck-remote to
  loopback and let a front expose it. Never bind a public address.
- **Optional off-tailnet LAN fallback** — keep the same `*.ts.net` origin
  working from your home LAN with Tailscale off; see
  [Off-tailnet LAN fallback](#off-tailnet-lan-fallback).

## Features
- **Detail-first dashboard** — sessions grouped by tree, each leading with its
  real last reply (read from the transcript). agent-deck's status is *not* shown
  (it can be unreliable); see [the operational note](#operational-note).
- **Ask → reply (async)** — send a prompt; the reply streams back over SSE when
  the turn finishes. Busy Codex sessions queue with `Tab` by default; choose
  **Steer current** to inject with `Enter`.
- **Photo attachments** — Camera or Photos in local Claude/Gemini composers;
  preview/remove up to four photos, add an optional caption, then send through
  agent-deck’s durable `--image` queue. Running Codex sessions do not support images.
  See [limits and delivery behavior](docs/design/phone-photos.md).
- **Slash commands** — `/clear`, `/compact`, `/context`, … sent via the CLI's
  slash-registration-gated path; shown as a "sent" confirmation (no phantom reply).
- **Guarded attention** — approval controls appear only when deck-remote actually
  detects a permission dialog on the pane, and shows you the real request text
  before confirm. Codex offers approve-once, approve-prefix, and decline;
  `request_user_input` calls render as answerable forms. Every response is
  revalidated against the live request before keys are sent. Claude's
  AskUserQuestion menus (one question or a tabbed set) are answerable from a card
  built from the transcript; the card appears while the session is open (SSE
  `attention` event, activity probe), the Deck row says `question` / `N questions`,
  and sending shows each step (`attention-progress`). Answer walks and card loads
  use their own tmux lane (one exec per 40 ms) outside the sweep's 2/s budget; a
  multi-select question offers checkboxes and Other text. Each toggle and the final
  review are verified against the pane; changed menu snapshots require a refresh.
- **Interrupt** — hold to send Codex `Esc`; success is reported only after the
  rollout records an abort/idle transition.
- **Live activity** — when an agent is working, see its thinking line
  (e.g. `Channelling… (1m 12s · ↓ 2.1k tokens)`), the in-progress tool, and
  subagent progress (`N/M agents done`), parsed best-effort from the pane.
- **Event-driven Web Push** — deck-remote owns its VAPID keys and pushes on
  *reliable* events (a reply settling, a real permission dialog), not on status.
  Presence-aware; iOS requires the PWA Added to Home Screen (secure context).
- **One-tap answers** — an open tower ask with `choices` (checked by tower's `journal.py`)
  shows them as buttons in the Tower tab and on its Inbox card. A tap posts the reply over
  the ordinary reply endpoint; a closed or changed ask refuses it, and each version of an
  ask takes one tap, also across a restart. The buttons come back only after a send that
  provably left nothing with tower. Without a connection the same answer is sent again by itself
  for about 20 seconds, then once per tap on "Send again"; it never arrives twice.
- **Face ID on heavy answers** — an answer that deletes, spends, gives a right or cannot be undone
  needs the phone's passkey, for exactly that answer to that wording, once, within 60 seconds. Tower
  marks the others `"heavy": false`; an answer without a mark is heavy. The server checks it, also
  for the typed form of such an answer. What it does not close: a phone with typing rights can still
  type into tower's own session, and other words than the answer go through as text.
- **Answers from another device** — a small device without a browser (an e-ink tablet, say) can give answers
  through a program on this machine: `POST /api/rc/handin/{state,answer,back,key,lost}`, from the machine
  itself only, with a device token minted with `"caps":["handin"]`, a right that stands alone and opens
  nothing else. An answer to a question is for the one version of it that was read. The question's own marks
  decide here what it needs: nothing, the device's passcode, or Face ID on the phone; HOLD, a changed
  question and a used one are refused. An answer that counts by the passcode is signed by the device; the
  others carry no signature. What needs Face ID waits in the Tower tab, for a day at most. A new device key
  waits there too, until you decide or the device is reported lost. A refused answer is a normal reply
  (`"state":"no"` with the reason: tower does not get it, for certain); `"quiet"` means that tower may have
  it and nobody knows. An error code always means "nothing was looked at, try again". Off until such a
  token exists.

## Requirements
- macOS or Linux with [`agent-deck`](https://github.com/asheshgoplani/agent-deck)
  installed and on `PATH`, plus `tmux`.
- Go ≥ 1.23 to build.
- Tailscale, with **HTTPS Certificates + MagicDNS** enabled in the admin console
  (required for iOS Web Push).
- **Run a single agent-deck instance per profile** — see the operational note.

## Build & run (dev)
```sh
go build -o deck-remote .
./deck-remote --listen 127.0.0.1:8781
# token defaults to ~/.agent-deck/web-token; or pass --token / DECK_REMOTE_TOKEN
# open http://127.0.0.1:8781/?token=<token>
```

## Deploy (always-on, HTTPS, push)
1. One-time: enable **HTTPS Certificates + MagicDNS** in the Tailscale admin console.
2. Install a launchd/systemd unit for `deck-remote` (a launchd template is in
   [`deploy/`](deploy/)), then front it with Tailscale:
   ```sh
   ./scripts/cutover.sh        # loads the service + runs `tailscale serve`, prints the phone URL
   ```
3. On the phone (Safari): open the printed URL → **Add to Home Screen** → launch
   from the icon → enable notifications in Settings.

## Pairing a phone

On the laptop: `scripts/pair-phone.sh [name] [caps]` (default `iphone act,run:ro,run:mut`; needs
`qrencode`). It prints a QR holding a **single-use, 3-minute pairing code**, not a token. On the
phone, open deck-remote from the home screen (Settings → Forget token first if it already has
one) and tap **Scan pairing QR**. The app mints its own device token and, for an `act` token,
offers **Set up Face ID** right away, with no 6-digit code (the QR is the same laptop-presence
proof, with more entropy; the grant lasts 5 minutes and works once). A second scan of the same QR
fails with "already used". If that happens to a QR you did not scan yourself, revoke the device.
Details: `pair.go`.

## On a tablet

The same page, no second app. In Chrome on Android: open the URL, **Install app**. The looks of it are
the two blocks at the end of the style sheet in `web/index.html`; `web/wide.js` has their conditions
and the keys.

- **On its side** (from 900 px wide and 600 high): the sessions and the tabs stay on the left, the open
  session or the page of the tab stands beside them. On the Tower tab: what waits for you | the open
  card with its answers.
- **Upright** (from 768 px wide and 900 high): one page at a time as on a phone, with lines that are
  not wider than reads well.
- **Keys**, on its side only: arrows move, Enter opens, Escape closes, `r` goes to the text field. No key
  answers, approves, sends or starts anything; Tab and Enter press a button, as in any page.
- A phone reaches neither block, also on its side.

## Off-tailnet LAN fallback

Optional. Lets the phone reach deck-remote at home **without Tailscale running**,
while keeping everything else identical.

The constraint that shapes the design: the service worker and the Web Push
subscription are bound to the **origin**. A separate LAN hostname would be a
second PWA install with a second subscription. So the origin stays
`https://<host>.ts.net` (no port) and only the *path to it* changes:

```
 Tailscale ON    phone ─ MagicDNS ─> 100.x:443 ─pf rdr─> 127.0.0.1:8443 (deck-remote, TLS)
 Tailscale OFF   phone ─ LAN DNS  ─> 192.x:443 ─pf rdr─> 127.0.0.1:8443 (same process)
```

- deck-remote terminates TLS itself (`--tls-cert`/`--tls-key`) with a
  `tailscale cert` pair — a real Let's Encrypt cert for the `*.ts.net` name, so
  there is nothing to trust manually on the phone. `tls.go` re-reads the pair
  when its mtime moves, so the ~90-day renewal needs no restart.
- It keeps listening on **loopback** and stays an unprivileged launchd *agent*;
  `pf` owns the privileged `:443`. The rdr's source tables (tailnet CGNAT range
  + your `/24`) are the access control — anything else finds nothing on `:443`.
- `tailscale serve` is dropped: pf now carries the tailnet path too.
- **Tower actions (reply-to-ask) are refused on the pf path.** Their second
  factor is the `Tailscale-User-Login` header, which only `tailscale serve`
  stamps (and strips from clients). The pf anchor is a pure `rdr`, so a client
  arriving through it keeps its own source address and could set that header
  to anything; the gate therefore trusts it only from a loopback peer, i.e. the
  serve hop. Keeping `tailscale serve` in front of the TLS port
  (`proxy https+insecure://127.0.0.1:8443`) for tailnet clients keeps replies
  working; LAN-only clients get the read-only Tower tab and Copy.

```sh
./scripts/lan-fallback.sh          # cert, launchd, pf anchor, boot daemon (needs sudo)
./scripts/lan-fallback.sh --off    # roll back to tailscale serve
```

The one step it cannot do is on your router: a **DNS override**
`<host>.ts.net → <this Mac's LAN IP>` plus a DHCP reservation, so the name still
resolves when MagicDNS is not answering. The script prints the exact line for
ASUS/Merlin dnsmasq and for Pi-hole/AdGuard.

Web Push already works off-tailnet without any of this — the service worker
renders the notification from the payload and never calls back to the server.
This is only about *opening and using* the app.

Caveat: pf `rdr` does not apply to traffic this Mac originates to itself, so
`curl https://<host>.ts.net/healthz` **from the Mac** will fail. Test locally
with `curl -k https://127.0.0.1:8443/healthz` and from the phone for the real
path.

## Configuration (flags / env)
| flag | env | default |
|---|---|---|
| `--listen` | `DECK_REMOTE_LISTEN` | `127.0.0.1:8781` |
| `--token` | `DECK_REMOTE_TOKEN` | contents of `~/.agent-deck/web-token` |
| `--profile` | `AGENTDECK_PROFILE` | `default` |
| `--proxy-profile` | `DECK_REMOTE_PROXY_PROFILE` | `--profile` |
| `--agentdeck-url` | `DECK_REMOTE_AGENTDECK_URL` | `http://127.0.0.1:8420` (optional web proxy) |
| `--tls-cert` | `DECK_REMOTE_TLS_CERT` | empty (plain HTTP behind `tailscale serve`) |
| `--tls-key` | `DECK_REMOTE_TLS_KEY` | empty; must be set with `--tls-cert` |
| `--stall-polls` | `DECK_REMOTE_STALL_POLLS` | `2`; consecutive unchanged 6 s polls before a working session is flagged stalled (pi keys on the output above its editor, so raise it if silent tool calls read as stalled) |
| `--approve-enter` | `DECK_REMOTE_APPROVE_ENTER=1` | off; approving a Claude prompt sends the key `1` only. On: Enter follows when the same dialog is provably still waiting a second later. Only for a Claude version where `1` alone does not answer a permission prompt |
| `--hold-kinds` | `DECK_REMOTE_HOLD_KINDS` | empty (every push goes out at once). `worktree`: the push for Claude's "enter this worktree" prompt waits 90 s, so that tower can answer it first. The card is in the Inbox at once. Gone by then: no push. Tower can claim a held prompt once (`POST /api/rc/attention/claim {session, grant}`, from the machine itself, with a device token minted with `"caps":["claim"]`, a right that can neither read nor answer); the push then goes out at the latest 3 minutes after deck-remote first saw the prompt. After a restart everything held goes out at once; a session that cannot be read then does not stop a push. A prompt that another one has replaced goes out at 3 minutes unless it is provably gone. During quiet hours the push waits for their end. No other kind of prompt can wait |
| `--bin` | `DECK_REMOTE_BIN` | `agent-deck` |
| `--tmux-bin` | `DECK_REMOTE_TMUX_BIN` | `tmux` |
| `--web` | `DECK_REMOTE_WEB` | `web/` next to the binary |
| `--tower-overview` | `DECK_REMOTE_TOWER_OVERVIEW` | empty (no tower tab); path to tower's `state/overview/overview.json` |
| `--tower-operator` | `DECK_REMOTE_TOWER_OPERATOR` | empty (tower actions refused); the Tailscale login (`Tailscale-User-Login` as stamped by `tailscale serve`) allowed to reply to asks, together with a device token minted with `"caps":["act"]`. Only honoured from a loopback peer (the `tailscale serve` hop, plain or `https+insecure`); refused from any other peer, e.g. the pf LAN fallback, where the header is client-controlled |
| `--tower-session` | `DECK_REMOTE_TOWER_SESSION` | `tower`; the agent-deck session that receives reply-to-ask messages |
| `--tower-root` | `DECK_REMOTE_TOWER_ROOT` | derived from `--tower-overview` (`<root>/state/overview/overview.json`); the tower checkout whose `scripts/journal.py` and `scripts/tower_tui.py` the Tower tab uses (read model + fold/close/queue/dismiss, BACKLOG start/defer/drop and GA TODO start/priority writes, all via `journal.py add`) |
| `--doc-roots` | `DECK_REMOTE_DOC_ROOTS` | `~/shared-work/git,~/src/agent-deck-rebase`; comma-separated directories the document viewer (`GET /api/rc/doc?path=&session=`) may read. 1 MB cap, UTF-8, regular single-link files only; symlinks are refused at any path component (`O_NOFOLLOW_ANY`) and the policy is re-checked on the kernel path (`F_GETPATH`). A best-effort name denylist applies inside every root (`.git`, `secret(s)`, `vault*`, `.ssh/.aws/.kube/…`, `.env*`, keys/certs, `*secret*`, `*credential*`, `*token*`, `*passw*`, `kubeconfig*`, `known_hosts*`, …) — on a root this size a blocklist is not the control; narrow the roots for real isolation. **Auth:** header bearer only (no `?token=`), a *device* token with `"caps":["doc"]` (or `act`; the shared token is refused), and when `--tower-operator` is set the request must come from a loopback peer carrying that Tailscale login — so the viewer, like tower actions, does not work over the pf LAN fallback. Reads and refusals are logged (path ≤512 B, device, login — never content) to `<state dir>/deck-remote-doc-reads.log` |
| `--sent-file-roots` | `DECK_REMOTE_SENT_FILE_ROOTS` | empty; extra directories (on top of `--doc-roots`) from which a file a Claude session sent with `SendUserFile` may be opened on the phone (e.g. `/tmp`). Every sent file shows as a card in the thread and inbox regardless; outside the roots the card says `on <host>: <path> — outside the allowed roots`. Same auth, denylist and symlink policy as the doc viewer, 30 MiB cap, HTML rendered in an opaque-origin sandbox. See [docs/design/sent-files.md](docs/design/sent-files.md) |
| `--doc-exts` | `DECK_REMOTE_DOC_EXTS` | `.md,.markdown,.txt`; add `.log` knowingly (logs carry tokens and env dumps). The PWA only auto-links the default extensions |
| `--tower-model-script` | `DECK_REMOTE_TOWER_MODEL_SCRIPT` | `scripts/tower_model.py` next to the binary |
| — | `DECK_REMOTE_RECALL=off` | unset. Claude history is read from `agent-deck recall timeline` (rows/v2) when `[recall] enabled = true` in agent-deck's config, else from the transcript parser; `off` forces the parser |
| — | (built in) tmux budget | every tmux exec (capture-pane, list-panes, show-environment) is paced to one per 500 ms (2/s sustained), backs off 1 s → 30 s after a tmux fault, and is skipped for sessions a fresh `list-panes -a` does not list. The 10-min `exec stats` log line reports `tmux=N throttled=M tmux-faults=F` |
| — | `DECK_REMOTE_RECALL_FOLLOW=off` | unset. An open session streams its rows from one long-lived `agent-deck recall follow` (max 8 at once, stops 60 s after the last history request) instead of a `recall timeline --since` exec per poll; `off` restores the poll |
| — | `DECK_REMOTE_RECALL_CHAIN=off` | unset. History spans `/clear` through `recall timeline --chain` when this agent-deck has it (feature-detected, falls back to the current conversation); `off` forces the single-conversation read |

## Operational note
deck-remote is CLI-first precisely so it needs **no second long-running agent-deck
process**. Do **not** run a headless `agent-deck web` alongside the interactive
TUI on the same profile: two writers to agent-deck's `state.db` corrupt the
registry (stale tmux names, sessions falsely shown as "error", session churn).
Keep `[instances] allow_multiple = false` and run one agent-deck instance per
profile. If you want the in-app terminal escape-hatch, run that single instance
as `agent-deck web` and point `--agentdeck-url` at it.

The PWA's header profile switcher scopes the **structured `/api/rc/*` surface**
(sessions, reply, history, ask, slash, approve) across all agent-deck profiles
via a per-call `-p` flag — safe because each call is an independent stock-CLI
process. The in-app **terminal** and **Web Push** stay bound to the single
proxied `agent-deck web` profile (`--proxy-profile`, default `--profile`); the
terminal affordance is disabled in the PWA whenever a different profile is
selected.

## Browser acceptance

`make e2e` runs the serial system-Chrome suite. For the WebKit mock-fixture lane,
run `make e2e-webkit-deps` once, then `make e2e-webkit`. See the
[e2e lane guide](e2e/README.md) for scope and single-spec commands, and the
[real-iPhone checklist](docs/iphone-acceptance.md) for PWA installation, native
composer/keyboard behavior, passkeys and push acceptance.

## Upstreaming
deck-remote's `/api/rc/*` endpoints work around one gap in agent-deck: there's no
HTTP endpoint to send input / get a reply / approve. The natural upstream is a
small in-tree PR adding `POST /api/sessions/{id}/message`, `/output`, `/approve`,
and a per-session SSE (matching agent-deck's web/CLI input-parity direction).
deck-remote would then opportunistically use those when present.

## License
[MIT](LICENSE).
