# iOS Simulator playtest

`make playtest` runs the PWA on an iPhone simulator using native touches and the
software keyboard. It covers Mobile Safari and the installed home-screen app, and
it needs no phone and no operator. Use it to verify a UI change before handing it
over, and attach the `summary.md` it writes.

```sh
make playtest                                 # all scenarios, PWA + Safari, plus the SW update path
SCENARIO=caret make playtest                  # one scenario (both lanes)
scripts/playtest.sh menu-single --lane pwa    # one scenario, one lane
scripts/playtest.sh --no-sw                   # skip the old-shell -> new-build step (faster)
scripts/playtest.sh --old-ref <sha>           # old shell to update from (default 5d480ba)
```

The run writes `artifacts/playtest/<UTC timestamp>/`, which is gitignored:

- `summary.md`: PASS/FAIL for each lane and scenario. Every check is listed with
  the values it compared, followed by links to the screenshots and video.
- `<lane>/<scenario>/NN-step.png`: `simctl` screenshots. These include the
  keyboard and native menus; WebDriverAgent screenshots do not.
- `pwa/caret/caret.mp4`: the keyboard and caret sequence.
- `run.log`, `appium.log`, `stack/server-<sha>.log`, `stack/fakedeck.log`, and
  `fakedeck-state.json` (every key and send that reached the fake TUI).

The exit status is 1 if any check failed. A clone boot takes about 4–12 minutes; no full run has completed end to end
yet (see REPORT.md).

## What it runs against

Nothing live. `playtest/stack.mjs` starts the following:

- **The real `deck-remote` binary.** It is built from the worktree, or from
  `--old-ref` for the update path. It runs with a temp `HOME`, a temp
  `DECK_REMOTE_STATE_DIR` and a temp `CLAUDE_CONFIG_DIR`, on free loopback ports.
  `--agentdeck-url` points at a dead port and there is no `--tower-overview`, so
  nothing can reach agent-deck web or tower's journal.
- **A fake agent-deck and a fake tmux.** These are the `playtest/fake/shim.py`
  wrappers. They forward each CLI call to `TestPlaytestFakeDeck` in
  `playtest_fakedeck_test.go`, which skips in a plain `go test ./...` unless
  `FAKEDECK_ADDR` and `FAKEDECK_DIR` are set. (The same file's
  `TestSweepExecCounts` does run there.) Its
  panes are rendered by `askSim`, the fake Claude TUI that the Go menu tests use
  (`askmenu_test.go`). A phone tap therefore travels the production path:
  attention, respond, `session send-keys`, then a re-read of the pane.
- **A loopback proxy that stamps `Tailscale-User-Login`.** It stands in for
  `tailscale serve`. Combined with an `act`-capability device token minted into
  the scratch store, it lets the typed-input gate (`typed.go`) see the operator
  exactly as it does in production.

The fixture sessions:

| Title | What it is |
| --- | --- |
| single question | Single-question pane with no transcript: the pane-only answer path. |
| other answer | A separate single-question menu, used for the Other free-text answer. |
| draft during menu | A single-question menu, used for the draft and Esc check. |
| two-question review | A two-question tabbed menu with its transcript: form, review, Submit. |
| resumed review | The same menu, already answered in the terminal and parked on the review. |
| unsupported menu | A tabbed pane with no transcript: read-only, Answer in terminal. |
| long draft | An idle session for composer and caret work; it replies to sends. |

## Scenarios

The scenarios come from PR #30's operator checklist. Each one asserts against
three oracles: the page DOM through Web Inspector, the native UI tree, and the
fake agent-deck's key and send log.

- **`menu-single`.** Tap the description of choice 2. The fake TUI receives
  exactly one key (`2`) and answers "Green". The card clears. The native tree
  shows no Copy or Look Up item, and no text is selected.
- **`menu-other`.** Tap the "Other answer" field, type with the keyboard, then
  tap "Send other answer". The fake TUI receives the typed text.
- **`review-two`.** Pick answers for both questions. Submit must be in the
  viewport and hit-testable, both in the DOM and natively. The menu then
  either clears (628caf5's server submits a complete form in one walk) or shows
  the terminal's review page, which is checked for the answers and submitted. A follow-up message is
  delivered exactly once and then shows the agent's reply.
- **`review-resumed`.** The review displays the answers chosen in the terminal.
  Submit sends only the review's `1` key.
- **`draft-menu`.** While a menu is open, a typed draft cannot be sent.
  Dismiss (Esc) keeps the draft and enables Send. On the unsupported menu,
  Answer in terminal opens `terminal.html`. Nothing is ever sent for the user.
- **`caret`.** Type a wrapping draft, move the caret, select backward, then
  hide and reopen the keyboard. The caret is located in pixels: it is the only
  thing on a still screen that blinks across six screenshots. The check requires
  it to fall inside the Message field's native frame and never on the Camera
  chip.
- **`sw-update-old` / `sw-update-new`.** Load the old build's shell (cache
  `deck-remote-v66`) in Safari and in the installed PWA. Swap the server to the
  new build on the same origin, then relaunch or reload. The checks require
  exactly `deck-remote-v69`, with the old cache deleted, and a working deck.

## Using it for a UI change

1. Run `make playtest`. To iterate quickly, run
   `scripts/playtest.sh <scenario> --lane pwa --no-sw` first.
2. Open `summary.md`. For every ❌, look at the screenshot named in the
   scenario's list.
3. When you add UI, add a scenario to `playtest/scenarios.mjs`. Locate elements
   by accessibility label (`t.d.tap('Label')`), assert state with `t.d.web(...)`,
   and assert delivery with `t.stack.state()`.
4. Hand the operator the summary path along with your change. Also list
   anything from the section below that your change touches.

### Writing scenarios

- **Taps.** Tap with `t.d.tap` / `t.d.tapEl`, which send real touches through
  WebDriverAgent. Don't call `.click()` in the page: a synthetic click skips the
  native gesture, callout and focus behaviour that the checklist is about.
- **Coordinates.** Use native accessibility rectangles, not DOM rectangles.
  With the keyboard up, the DOM's visual viewport is offset from the screen.
- **Typing.** `t.d.type` types through the software keyboard. The harness types one
  key per call, after the keyboard has finished appearing. Letters were still
  dropped on a throttled device (cause not established), so assert on the field's
  value.
- **Fixtures.** New fixtures go in `ptDeck.reset()` in
  `playtest_fakedeck_test.go`. Each session gets an `askSim`, a static pane, or
  idle.

## Laptop load

The simulator runs on the same laptop as the live deck-remote. On 2026-12-01 a
fresh device's first boot pushed the load to about 250 and stalled the
operator's phone. Since then:

- **Refusal at start.** `make playtest` refuses to start while the 1-minute
  load is above `PLAYTEST_MAX_LOAD` (default 20), and exits with status 3.
- **Pauses between scenarios.** Between scenarios the runner waits for the load
  to come back under the limit. After 10 minutes over the limit, it aborts.
- **Golden device.** First-boot work happens once, on the `deck-playtest-golden`
  device. That boot runs at background priority (`taskpolicy -b`, `renice 15`)
  until the device's CPU stays under 25% for a minute.
- **Clone per run.** Every run boots `deck-playtest`, an APFS clone of the
  golden device. The clone has no old PWA or service-worker state, and the
  golden's one-time data setup is already done.
- **The clone's boot is still heavy.** It takes about 4–12 minutes and drives
  the load to about 20–90.
- **How the boot is throttled.** The device's process tree is reniced until its
  launchd answers. The lean daemon set is then disabled (`launchctl disable`
  lasts only for the current boot, so it is reapplied on every boot), and the
  tree is switched to background QoS. Apps launched later, plus Appium and
  WebDriverAgent, are only reniced (`nice 10`): iOS kills an app that launches
  too slowly under background QoS. The next run replaces the clone.
- **Watchdog.** The device is shut down if the 1-minute load stays above 40 for
  2 minutes, or if the live server's root takes more than 1 s twice in a row.
- **Crash reports.** Simulator crash reports (`.ips` with platform 7) written
  during a run, including ones written up to 60 s after shutdown, are moved
  into the run's `sim-crash-reports/`.
- **Iterate on one boot.** Use `scripts/playtest.sh --hold`. Write
  `[pwa|safari] <scenario…>` or `quit` to `artifacts/playtest/<ts>/hold.cmd`.
  Scenarios are re-imported for each command.
- **Shutdown.** There is at most one booted simulator, and `xcrun simctl
  shutdown all` runs on exit even after a failure.
- **No parallel suites.** Don't start a playtest while `make test` or
  `make e2e` is running.

## Toolchain (why these)

- **Xcode 27.2 `simctl` and the iOS 27.2 simulator runtime.** These come from
  `xcodebuild -downloadPlatform iOS`, about 8 GB. The runner boots one
  iPhone 16 Pro, cloned per run from a settled golden device (see Laptop load
  above), and shuts every simulator down on exit.
- **Appium 3 with the XCUITest driver, plus WebdriverIO.** These are installed
  into `playtest/node_modules` and `playtest/.appium` with no sudo. One protocol
  covers native touches, keyboard, the accessibility tree, the home screen and
  the Safari Web Inspector contexts. That last one includes the installed web
  app: it is reachable through `com.apple.SafariViewService` once
  `includeSafariInWebviews` is set. Alternatives not evaluated hands-on:
  - `idb` cannot reach the web inspector.
  - `ios_webkit_debug_proxy` is for physical devices only.
  - `safaridriver` drives Safari but cannot drive the home screen or a
    standalone web app.
- **`pngjs`.** Pixel diffing for the caret blink.

## What the simulator does not prove

- **Device hardware.** The simulator runs on the Mac's GPU and WebKit build for
  the simulator. Rendering timing, the keyboard's exact height, and the
  interplay of the caret with ProMotion can differ on a device. A device-only
  layout bug can still pass here.
- **Backward selection.** It is applied with `setSelectionRange(…, 'backward')`,
  so the harness checks that the app keeps it. Dragging the native selection
  handles is not automated.
- **Callouts.** Copy and Look Up are detected through the accessibility tree
  after a short tap. A long-press callout is a different gesture and is not
  exercised.
- **PWA token.** The installed app has its own storage. The harness provisions
  the token with `localStorage`, the equivalent of pasting it. It does not test
  QR pairing, Face ID or passkeys, push notifications, the camera or the photo
  picker. Those remain in [iphone-acceptance.md](iphone-acceptance.md).
- **Network.** The run uses `http://localhost`, which is a secure context, over
  loopback. It does not test Tailscale, TLS or a real network.
- **Share sheet.** Rows are tapped by position on the pinned device. A new iOS
  version or a different device can move them; `install-*.png` shows where.
