# iOS Simulator playtest harness: PR #30 phone checklist on 628caf5

Branch `feat/ios-playtest-1201`, based on `main` at `628caf5`. Commits are local only: nothing was pushed or deployed, the live deck-remote (`:8443`) was not touched, and no live agent-deck session was used. The only interaction with live systems was a read-only `GET https://127.0.0.1:8443/` latency probe from the watchdog, which tower requested. How to use the harness is documented in [docs/PLAYTEST.md](docs/PLAYTEST.md).

## Verdict on PR #30's operator checklist

All rows come from the installed home-screen PWA on the iOS 27.2 simulator, against the deck-remote server and web build from exact `628caf5` (`--new-ref 628caf5`; the `14-00-50` run.log records `swapped server to 628caf5` at 14:07:20Z, and its summary.md is a mid-hold snapshot). Checks that only the simulator can make are marked as such.

| # | Checklist item | Result | Evidence (under `artifacts/playtest/`) |
| --- | --- | --- | --- |
| 1a | Tap the description of a non-first choice: the answer is accepted once, the menu clears, and no Copy/Look Up appears. | **PASS** | `2026-12-01T12-40-50/pwa/menu-single/*` (summary: 5/5) |
| 1b | Other, on a separate menu | **PASS** | `2026-12-01T14-00-50/pwa/menu-other/01-typed.png`, `02-settled.png` (3/3) |
| 2a | Answer two questions; Submit is reachable without scrolling | **PASS** | `2026-12-01T14-00-50/pwa/review-two/02-answered.png`, `03-after-submit.png` |
| 2b | On a resumed review, the displayed answers are correct and Submit sends only Submit | **PASS** | `2026-12-01T12-40-50/pwa/review-resumed/*` (4/4) |
| 2c | A follow-up gets a reply rather than staying in progress | **PASS (Mobile Safari)**. PWA: delivered once, but its reply check is harness-confounded | `2026-12-01T15-49-34/safari/review-two/*`: delivered exactly once and the reply appeared in the thread. PWA (`2026-12-01T15-49-34/pwa/review-two`): Send fired while synthetic keys were still landing, so "Follow u" was sent once. The app sent what was in the field, and the reply check's text match failed on that. |
| 3a | A draft typed while a menu is open survives Esc, Send becomes available, and nothing is auto-sent | **PASS (app)** | run.log `14-00-50`: the field held the same string before and after Esc. The run's FAIL is a harness artifact (see the note below). |
| 3b | On an unsupported format, Answer in terminal works and nothing is auto-sent | **PASS** | `…/draft-menu/03-unsupported-draft.png`, `04-terminal.png`, `05-back-from-terminal.png` |
| 4 | The keyboard caret follows the text, never the Camera chip | **PASS** while typing and wrapping (PWA: pixel check; Safari: screenshot). **PASS** for hide/reopen in Mobile Safari (video). Tap-to-move inconclusive. Hide/reopen in the PWA NOT RUN. | PWA `2026-12-01T14-00-50/pwa/caret/01-typed-wrapped.png`. Safari `2026-12-01T15-49-34/safari/caret/01-typed-wrapped.png` (caret at the end of the text), `hide-sequence-293-302s.png` (keyboard hides, sheet settles at full height within about 3 s), `05-reopened.png` (caret check PASS). |
| — | Service-worker update path (old shell → new build) | **PASS** in the PWA and in Mobile Safari. CSP was not asserted beyond the deck rendering; the console was not captured. | `2026-12-01T15-49-34/summary.md`: v66 under 5d480ba, then v67 only after the swap to 628caf5, and the deck renders (both lanes) |

### Item details

**1a (single-question menu).**
- The harness tapped the description line of choice 2 ("Green") with a real touch.
- The fake TUI received exactly one key, `2`, and the card cleared.
- The accessibility tree showed no Copy, Look Up or Translate item, either 350 ms or 1.5 s after the tap.
- The DOM selection was empty.

**1b (Other).**
- The harness tapped "Other answer", typed with the software keyboard and tapped "Send other answer".
- The fake TUI received `4`, then the text, then Enter, and recorded the answer.
- The card cleared, with no callout.

**2a (two-question review).**
- After both choices, "Submit answers" was in the viewport and hit-testable, both natively and through `elementFromPoint`.
- Choosing options sent no keys (no accidental Dismiss).
- 628caf5 submits a complete form in one walk: the menu cleared with Orange and Roomy, and no separate review stop appeared. This matches the HTTP-level fixture check.

**2b (resumed review).**
- The card showed "Orange" and "Roomy", the answers chosen in the terminal.
- Submit sent only `1`.

**3a (draft during a menu).**
- While the menu was open, Send was disabled.
- Dismiss (Esc) sent only `Escape`. Send then became enabled.
- Nothing was sent at any point.
- The draft stayed in the field: run.log shows the same string before and after Esc.
- Both FAIL lines in the run are a harness typing defect: the first key was dropped while the keyboard animated in, so the field held "Raft typed…" from the start. Since fixed with a keyboard-ready wait.

**3b (unsupported format).**
- The menu was read-only, with "Answer in terminal" linking to `/terminal.html?id=pt-unsupported`.
- Tapping it opened the in-app terminal.
- After going back, nothing had been sent, and the composer still held the draft.

**4 (caret).**
- A wrapped three-line draft was typed with the software keyboard.
- **Caret position.** The caret's blink was located in pixels, by diffing six simctl frames. It was inside the Message field's native frame and did not overlap the Camera chip. A second sample, labelled "reopened" in the run, gave the same result. The keyboard had not actually hidden, so that sample was really a second tap to place the caret.
- **Backward selection.** It survived the 600 ms viewport settle, with the selection range and direction unchanged and focus kept. The selection highlight and handles paint inside the field (`03-backward-selection.png`).
- **Inconclusive.** After a tap to move the caret, no caret-shaped blink was found, so "caret moved up to the first line" could not be judged from pixels.
- **Harness fault.** The "keyboard hides" check failed because the harness's hide action did nothing. The fix (tap the app's "Hide keyboard" chip) was added after this run, so hide/reopen was not exercised by a working hide.

**Copy/Look Up evidence.** The PASS rests on two things: the accessibility tree had no callout items, and the 350 ms screenshot (`12-40-50/pwa/menu-single/02-after-tap.png`) shows no callout and no selection, with "answers submitted". The detector has no positive control: it has never been shown to see a callout.

### Boot 2 (2026-12-01 15:49–16:16Z, AC power, operator GO "playtest boot 2"), on 628caf5

Artifacts: `artifacts/playtest/2026-12-01T15-49-34/`. Peak 1-minute load 84, and the watchdog did not trip. Load read 133 just after shutdown. The run caused 9 simulator crash reports, which were moved into the run's `sim-crash-reports/`. The PWA was installed via Spotlight.

**Mobile Safari lane: 1a, 1b, 2a, 2b, 2c, 3a and 3b all PASS on app behaviour.**
- 1a passed 5/5.
- 1b: the "Other" text reached the TUI once. The FAIL is a text mismatch: typing produced "PURple stripest".
- 2a, 2b and 2c passed fully: the follow-up was delivered once and the reply appeared.
- 3a and 3b passed 9/9.

**Caret in Mobile Safari:**
- Visually correct while typing.
- After "Hide keyboard", one transient frame shows the sheet displaced downward, with the deck visible above it (`04-keyboard-hidden.png`, about 1 s after the tap). It settles at full height within about 3 s (video strip). The harness's "hidden" check sampled that transient, so its FAIL is not an app defect.
- With the keyboard hidden, the collapsed composer shows about 1.5 lines of a 3-line draft. That may be the design.

**PWA lane:**
- 2a passed again.
- In 2c, Send fired before all the synthetic keys had landed (see the table).
- The PWA caret scenario could not open its card ("long draft" not found after the review scenario). PWA hide/reopen therefore remains NOT RUN.

**Not run (before boot 2).** The Safari lane scenarios were not run (only its old-shell SW check). 2c's reply check was not run either.

**App defects found.** None confirmed, on 628caf5 in the simulator.

**Unresolved: one missed Send tap.** In `review-two` (14:09:40Z), Send was enabled with the keyboard up. The harness tapped its accessibility frame at (363, 568) pt, while the painted button was at about (363, 470) pt (`review-two/04-follow-up.png`). Nothing was sent. With the keyboard open, the accessibility frame and the paint disagreed by about 98 pt. This is consistent with the sheet being moved in document coordinates while the visual viewport is panned. It was a harness mis-tap, not a confirmed defect, but VoiceOver or Switch Control could hit the same mismatch. It should be checked on a device.

**UX observation.**
- In the two-question form, an option row can sit under the fixed Dismiss/Submit bar.
- An earlier harness version tapped "Roomy" at its accessibility centre and hit **Dismiss (Esc)** instead, which dismissed the menu (`2026-12-01T11-19-56/pwa/review-two/02-error.png`).
- A user could do the same when an option is partly hidden behind the bar. Consider extra bottom padding or scroll margin in the scrolling choices.

## What was built

All of it is reached through `make playtest` (or `scripts/playtest.sh [SCENARIO…] [--lane both|safari|pwa] [--old-ref] [--new-ref] [--no-sw] [--hold]`). Each run writes `artifacts/playtest/<ts>/` (gitignored) with `summary.md` (pass/fail per check, with values), screenshots for every step, `caret.mp4`, and the Appium, server and fake-agent-deck logs.

- **The real deck-remote binary, isolated** (`playtest/stack.mjs`).
  - It runs with a temp HOME, state dir and CLAUDE_CONFIG_DIR, on free loopback ports. The old build comes from `git archive`.
  - `--agentdeck-url` points at a dead port, and there is no `--tower-overview`.
  - A loopback proxy stamps `Tailscale-User-Login` (standing in for `tailscale serve`), and an `act` device token is minted into the scratch store. Together these let the typed-input gate act exactly as in production.
- **A fake agent-deck and tmux.**
  - `playtest/fake/shim.py` forwards each CLI call to `playtest_fakedeck_test.go` (`//go:build playtest`, never part of `go test ./...`).
  - That fake reuses `askSim`, the fake Claude TUI from `askmenu_test.go`. A phone tap therefore exercises the production path: attention, respond, `session send-keys`, then a re-read of the pane.
  - It serves seven fixture sessions: single question, Other, draft-during-menu, two-question review, resumed review, unsupported (tabbed, no transcript), and long draft.
- **The driver** (`playtest/lib/sim.mjs`, `lib/pwa.mjs`, `scenarios.mjs`, `run.mjs`).
  - Appium 3.9.1 with the XCUITest driver and WebdriverIO 9.33.1, installed locally with no sudo.
  - Taps are real touches located by accessibility label. Typing goes through the software keyboard. Screenshots come from `simctl io` (WDA's omit the keyboard).
  - Page state is read through the Safari Web Inspector protocol, which also works in the installed web app via `com.apple.SafariViewService`.
  - PWA install runs through Share → View More → Add to Home Screen → icon.
  - The installed app's separate storage is given the token via `localStorage`, which is equivalent to pasting it.

## Toolchain and why

| Need | Choice | Why |
| --- | --- | --- |
| Simulator | Xcode 27.2 `simctl` and the iOS 27.2 runtime (24B8117, 7.7 GB), downloaded with `xcodebuild -downloadPlatform iOS` | Already installed with Xcode; no sudo and no license prompt were needed. |
| Touches, keyboard, home screen, native UI tree | Appium plus XCUITest (WebDriverAgent) | A single no-sudo protocol covers native UI, Safari and the standalone web app. |
| DOM | Appium web contexts (Safari remote inspector) | Not evaluated hands-on: `idb`, `ios_webkit_debug_proxy` (documented as device-only) and `safaridriver` (Safari only). Console capture is not implemented. |
| Pixels | `pngjs` | Detects the caret blink and the expanded share sheet. |

## Disk

- **Before:** `df` reported 24 GiB available. Tower's cleanup list freed little visible space (the Go cache was already nearly empty).
- **Cleanup that I ran:** uv freed 1.5 GiB; `~/.npm/_npx` 3.8 GiB and Homebrew downloads 2 GiB were deleted. `df` did not move, because Time Machine local snapshots pin the freed blocks. Important-usage capacity was 76.8 GiB.
- **Download:** tower decided to go ahead based on important-usage. The download completed. `xcodebuild` then began fetching a second build (24B91016s, 8.3 GB), which I stopped.
- **After the runtime install:** `df` 11 GiB, important-usage 64.3 GiB.
- **Now:** `df` 22 GiB, important-usage 55.8 GiB.
- **Space held by this work:**

  | Item | Size |
  | --- | --- |
  | Simulator runtime | 7.7 GB |
  | CoreSimulator devices (golden plus last clone) | 6.7 GB |
  | WebDriverAgent DerivedData | 222 MB |
  | `playtest/node_modules` plus `.appium` | 269 MB |
  | `artifacts/` | 737 MB |

## Laptop impact (incidents) and what changed

- **First boot.** A fresh device's first boot, plus erase-per-run, drove the laptop's load to about 250. The live deck-remote took 1–12 s to answer and the operator's phone hung (tower's 11:4x report).
- **Old runner processes.** Runner processes from earlier runs never exited: an interval kept them alive. Their watchdogs could act on later devices. Fixed: the runner now always calls `process.exit`.
- **Last aborted run.** It left a device booted with load about 147. I shut it down at 14:49Z and have not booted since.
- **Changes now in the harness:**
  - **Start refusal.** It refuses to start above 1-min load 20, pauses between scenarios, and aborts after 10 minutes over.
  - **Watchdog.** It shuts the device down when the load stays above 40 for 2 minutes, or when the live root takes more than 1 s twice in a row. It tripped once (2.51 s) and did its job.
  - **Golden device.** One golden device is settled once (18.2 min, peak load 43), and an APFS clone is booted per run.
  - **Boot priority.** The device's process tree is reniced until its launchd answers, then switched to background QoS.
  - **Lean daemon set.** It is applied as early as possible on each boot. `launchctl disable` lasts only for the current boot in the simulator, so it cannot be baked into the golden device.
  - **Shutdown.** `simctl shutdown all` runs on exit, through a script trap and the runner's `finally`. One aborted run still left a device booted: I had killed its runner with `pkill`, which skips `finally`. Signal handlers now shut the simulator down (SIGINT/SIGTERM/SIGHUP). Shutdown errors are still swallowed.
- **Clone boots are still heavy.** They take about 4–12 minutes and peak at load 23–86. Fully throttling the boot avoided the spike but stretched it to 11–12 minutes and broke Appium session creation.
- **Next step.** Run playtests when the laptop is otherwise idle, or move them to a separate Mac.

**Crash pop-ups.**
- In the 27.2 simulator runtime, `intelligencetasksd` traps every 10–20 s. Several other Apple Intelligence, Siri, widget and analysis daemons crash during boot. `dtdeviceinfod`, `dtuhidd` and AppIntentsLiveEntityService crash at shutdown.
- Each crash writes a host `.ips`, and macOS notifies the operator.
- The lean set stops the crash loops once applied. The boot-window and shutdown crashes cannot be prevented from inside the device.
- Every run now moves its platform-7 `.ips` files, including those written up to 60 s after shutdown, into its artifacts.
- Cleanup of simulator reports from my runs:
  - I deleted 74 (11:07–12:18 local) at tower's request.
  - I moved 52 later ones to `artifacts/playtest/sim-crash-reports-earlier/`. Moved, not deleted, so they can be put back.
  - I did not touch the other reports.
- Stopping the pop-ups entirely would need a host setting. That is tower's or the operator's decision, and I did not change it.

## What the simulator cannot reproduce compared with a real iPhone

- **Rendering and input.** Rendering timing, the keyboard's exact height and the caret's native paint all run on the Mac's GPU and the simulator's WebKit. Pixel-level caret results are evidence, not proof, for a device.
- **Gestures not exercised.**
  - Backward selection is set programmatically with `setSelectionRange(…, 'backward')`. Native drag handles are not driven.
  - Long-press callouts are not exercised.
- **Device features.** Face ID and passkeys, the camera and the photo picker, push delivery, QR pairing, and real Tailscale/TLS networking are not covered. The run uses `http://localhost`, which is a secure context. Those items remain in `docs/iphone-acceptance.md`.
- **Typing.** Synthetic typing differs from a person, and autocorrect differs. On the throttled device, letters were dropped: about 113 keys took roughly 3 minutes. The cause is not established. It affected only the harness's text checks.

## Known harness gaps (next worker)

- **No clean full pass yet.** No single run has passed all scenarios end to end. The fixes after `2026-12-01T14-00-50` are committed but have not run against a device. They are:
  - the keyboard-ready wait,
  - the "Hide keyboard" chip,
  - the Send label,
  - the `hideKb` recursion fix,
  - the 6-minute scenario cap,
  - PWA launch with verification, retry and a Spotlight fallback.

  Next step: one `scripts/playtest.sh --lane both --new-ref 628caf5` on an idle laptop, or `--hold`, which keeps one boot.
- **Fragile install coordinates.** The share-sheet rows are tapped by coordinates for iPhone 16 Pro on iOS 27.2.
- **2c fixture.** The fake agent-deck appends a reply to the transcript, but that reply has never been seen reaching the thread.
- **Repo gate.** `make test` passes: Go `ok`, web 284/284. `go list ./...` shows only the root package, because `playtest/node_modules` and `artifacts/` hold no Go packages.
- **Inconclusive caret check.** Caret detection after a tap-to-move is inconclusive and needs more frames or a longer settle.
