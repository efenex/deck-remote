# Phone menu and caret repair

Branch `fix/remote-menu-trap-1130`, based on `5d480ba`. Fixture-only verification; nothing pushed, deployed, restarted, or sent to a live pane.

## Why the phone got stuck

- **Single question.** The screenshot shows the pane-only renderer (its “Waiting for your choice” heading, terminal footer and native “Type something.” / “Chat about this” rows distinguish it from the form). At `5d480ba`, `question.go:104–119` always made that card read-only; `harness_claude.go:186–189` required a matching transcript to answer. `web/app.js:3576–3594` rendered plain text divs that looked like buttons; `web/app.js:3393–3415` disabled the whole composer. The screenshots don't establish why transcript matching failed on that session.
- **Multi-question.** `web/app.js:3354–3363` kept a card solely by request ID even when its available actions changed. A complete review wasn't a distinct phone action (`askmenu.go:424–451`); the form's only Submit was inside the scrollable choices (`web/app.js:3541`). The partial-error copy promised a button regardless of what was actually docked. Separately, a late `/ask` receipt could recreate a follow-up spinner after SSE had already settled it (`web/app.js:3245–3253` at baseline). The receipt ordering is reproduced in a unit fixture, not attributed to the operator's session as a proved fact.
- **Caret.** The screenshot shows an insertion caret vertically below the text. The keyboard-open editor was in a fixed sheet moved during viewport pans; a 600 ms settle callback also reset its selection (`web/index.html:252`, `web/app.js:2123–2162` at baseline). The fixed layer and backward-selection loss are reproducible; desktop WebKit cannot establish exactly where native iOS paints its caret.

## What changed

- A complete, unambiguous single-question pane can be answered without a transcript (`question.go:107`, `harness_claude.go:185`). Only genuine answer rows become buttons. A tap uses the guarded answer route, rereads the live pane and sends the selected digit. In the recorded Claude question TUI the digit itself commits; an extra Enter could hit the *next* prompt. Other text uses the existing inline-input path. Permission approvals still require a hold.
- A completed review shows the terminal's actual answers plus a separate, snapshot-bound Submit (`askmenu.go:492`, `web/app.js:3524`). No guessed keys for incomplete/unknown formats or mismatched reviews. Verified menus offer a guarded Esc; when only the terminal can answer, a same-window, profile-checked terminal path is shown. Without a transcript, intermediate multi-tab pages can be dismissed or answered in the terminal; the verified final review can still be submitted from the phone.
- The card refresh distinguishes form, review and read-only views. Submit/Dismiss sit outside the scrolling options; taps do not invoke text selection or the iOS callout (`web/app.js:3337,3495,3579`, `web/index.html:527`). Menu actions require positive exit evidence before claiming success (`askmenu.go:649`). Users can draft during a menu; Send and slash delivery wait so a draft cannot be typed into a dialog (`web/app.js:2452`). Closing the menu does not auto-send the draft. A late HTTP receipt no longer resurrects the follow-up spinner (`web/app.js:3233`).
- With the keyboard open the sheet uses document coordinates and no longer rewrites the native selection (`web/index.html:263`, `web/app.js:2123,2154`). PWA shell/cache bumped together to v67.

## Verification

| Check | Result |
| --- | --- |
| `make test` with temporary empty HOME and offline Go dependencies | Go: `ok github.com/efenex/deck-remote 19.800s`; web: 283 pass, 0 fail, 1 skipped (tower fixture comparison cannot find the separate checkout in empty HOME). |
| `node --test web/*.test.js` with normal fixture paths | 284 passed, 0 failed, 0 skipped. |
| `npm --prefix e2e run test:webkit` | 25 mock-server browser tests passed, 0 failed. |
| `composer.e2e.mjs` + `menu.e2e.mjs`, Chromium and WebKit | 4/4 passed on each: real hit targets, retained draft, same-ID two-question recovery, landed follow-up receipt, and keyboard-open geometry/selection. |
| `git diff --check` | Clean. |

`question_test.go:143–250` exercises exact fake CLI keys, stale/replayed cards, unsupported rows, review snapshots and missing closure. Neither browser suite connects to a real terminal.

## Operator check after merge and deployment

1. In the installed iOS PWA, open a benign single-question menu. Tap the description of a non-first choice: verify the intended answer is accepted once, the menu clears and no Copy/Look Up appears. Test Other on a separate menu.
2. Answer two questions. Verify Submit is reachable without scrolling to the last row; on a resumed review verify the displayed answers before tapping Submit. Send a follow-up and verify it gets a reply rather than staying in progress.
3. Type a draft while a menu is open. Dismiss (Esc); verify the draft remains intact and Send becomes available. For an unsupported format use Answer in terminal. No action should submit the draft for you.
4. Open the keyboard in the Message field, type and wrap a line, move the caret, select text backward, then hide/reopen the keyboard. The caret should follow the text, never the Camera chip. This native iOS paint check is still outstanding.
