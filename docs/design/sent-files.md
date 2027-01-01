# Sent files (Claude Code SendUserFile)

A Claude session can send local files to the user with its `SendUserFile` tool. deck-remote
shows each call as a card in the session thread and in the inbox, and can open the file on the
phone when that is safe. Code: `sentfile.go`, `web/sentfile.js`.

## Transcript shape (Claude Code 2.1.x)

- Call: an `assistant` line with a content block
  `{type:"tool_use", id:"toolu_…", name:"SendUserFile", input:{files:[abs paths], caption?, status, display}}`.
- Result: a `user` line with `{type:"tool_result", tool_use_id, content:"N files delivered…" | "1 file could NOT be delivered…"}`
  and a top-level `toolUseResult:{caption, display, attachments:[{path, size, media_type, isImage,
  pathValidated, file_uuid?, upload_error?, upload_error_code?, partial_error?, content_sha256?}]}`.
  A successful result can say `1 file delivered to user.` and omit `file_uuid` entirely
  (observed in 2.1.345). An attachment's own `upload_error`, `upload_error_code` or
  `partial_error` takes precedence. Partial delivery counts as a failure. The card's
  `partial` flag selects the "partly delivered" label, so ordinary error text cannot
  suppress "not delivered". A call with `is_error` fails every file. If the first line
  claims success, the failure header or "tool reported an error" supplies the reason.
  Duplicate inputs consume matching attachments in order. A failure on the first
  match still vetoes delivery for a later copy.

  Under `N files could NOT be delivered`, each indented path can identify one failed file.
  A unique path followed by a space, colon, opening parenthesis or end of line counts
  even with an unfamiliar size format. If several prefixes match, only the longest
  with a recognized suffix can count. All matching prefixes still fail. A delivery
  arrow such as `→ file_uuid: 1` supplies neither a failure count nor a reason.
  Only an unlisted sibling with no error can benefit from an unfamiliar suffix.
  For this check, a matching input or attachment basename at a path boundary in
  the indented block keeps the file failed even if the directory differs.
  Count each resolved input path once across attachment errors and listed paths.
  Unmatched attachments cannot explain a failure. If any count is unreadable, fewer
  than N failures are accounted for, or no matched attachment has its own error,
  the header also applies to every remaining file.
  `partial_error` is known only from the 2.1.345 binary's strings; its shape is unconfirmed, so a
  string, `true` or an object (`message`/`error`) counts, and `null`/`false`/`""` do not.
- The transcript also carries `api-request-blob` copies of both. They are ignored.

No equivalent was found on this host for Codex or opencode. The feature is Claude only.

## Detection

`scanSentFiles` reads the transcript incrementally and keeps state per path. It decodes only
`assistant` lines that contain `"SendUserFile"`, and `user` lines with a `tool_use_id` once a
call is pending. A card is built when a result arrives for a `tool_use` block named
`SendUserFile`. Prose mentions, blob copies and results that belong to other tools never yield a
card or a path.

The card shows, per file: name, size, delivered or not (with the reason) and the caption. When
the file cannot open here, it shows `on <host>: <path> — <why>`.

- **Thread:** `/api/rc/history` splices the cards in by timestamp. This works for both
  transcript-parsed and recall-served history.
- **Inbox:** the watcher baselines each Claude session's cards when it first sees the session.
  After that, each new card pushes a `file` entry that carries the card and the id of the
  transcript it was read from. Each time the inbox is read, `refreshSent` replaces the stored
  card by what the open call would do now: a file that is gone or changed, or whose session or
  transcript can no longer be found, says so and offers no button.

### After a `/clear`

A `/clear` starts a new transcript, so an older card is not in the session's current one.
`sentHome` then looks for the card in an earlier transcript of the same session, under these rules:

- This server's own inbox has a `file` entry for that session id and that `tool_use` id. Without
  one nothing earlier is looked at.
- The entry names its transcript. An entry from before that was recorded has no name; for it the
  links that Claude Code writes near the top of a new transcript lead back:
  `{"type":"derived-from","sessionId":…,"sessions":[{"type":"claude_code_session","id":…,"via":"clear"}]}`.
  Only `via: "clear"` is followed. A fork, a resume or a subprocess can come from another session.
- The card is read from that transcript again, with every check below. The inbox entry itself
  never yields a path.

## Open

1. The phone sends `{session, card, index}` to `POST /api/rc/sentfile/open`. It never sends a
   path. The route sits behind `authDoc`: a device token with `doc`/`act`, a header-only bearer,
   and the operator via serve.
2. The server finds the session and its transcript (or an earlier one, see "After a `/clear`"),
   then the card by `tool_use` id. It takes the
   path from that call's `input.files`, matched to the result attachment Claude Code validated
   (`pathValidated`). A relative input path is resolved against the `cwd` of the tool_use line;
   the card then carries the attachment's absolute path.
3. Policy (`openSent`), reusing `doc.go`:
   - **Roots:** the doc roots plus `--sent-file-roots`. The default adds nothing. `/` and the
     home directory are refused as extra roots (the denylist is relative to the root).
   - **Denylist:** the `fold()`ed denylist, applied to both spellings.
   - **Symlinks and open:** symlinks are resolved and re-checked. The file is opened with
     `O_NOFOLLOW_ANY` and the kernel path is re-checked.
   - **File checks:** a single-link regular file, at most 30 MiB.
   - **Unchanged since sent:** the size must match the recorded one; a file with no recorded size
     is not served. The `content_sha256` comparison exists, but no real Claude Code 2.1.x
     transcript on this host carries that field, so in practice the check is size-only.
   - **Type:** a server-side extension table decides the type. The transcript's `media_type` is
     never trusted. The path as sent and the file actually opened must have the same extension
     (a `x.html` symlink to `notes.txt` is refused).
4. The response is a URL `/api/rc/sentfile/raw/<ticket>/<name>`.
   - **Ticket:** 256-bit, kept hashed, and valid for 2 minutes, not single-use (PDF viewers send
     Range requests). It is bound to the session, card and index, so a fetch can only reach
     that one file. The minting device is logged with the open; a fetch is not re-checked
     against it (an iframe cannot send the bearer).
   - **Re-check:** each fetch re-runs step 3.
   - **Logging:** the request log redacts the ticket.
   - **Gate:** with `--tower-operator` set, the raw route also requires the serve hop and the
     operator login.

## Rendering

| kind | types | response CSP | phone |
|---|---|---|---|
| html | .html .htm | `sandbox allow-scripts allow-downloads; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'` | iframe `sandbox="allow-scripts allow-downloads"`, no "Open in tab" |
| image | .png .jpg .jpeg .gif .webp | `sandbox; default-src 'none'; …` | `<img>` |
| pdf | .pdf | `default-src 'none'; frame-ancestors 'self'` (browser PDF viewers refuse a sandbox) | iframe, no sandbox |
| text | .md .txt .json .csv .tsv .yaml .yml | `sandbox; default-src 'none'; …`, served as text/plain | iframe `sandbox=""` |
| video | .mp4 .mov | `sandbox; default-src 'none'; …`, inline, `video/mp4` or `video/quicktime` | `<video>` |
| audio | .mp3 .m4a .wav | `sandbox; default-src 'none'; …`, inline, `audio/mpeg`, `audio/mp4` or `audio/wav` | `<audio>` |
| download | .svg .zip .gz .tgz .xlsx .docx .pptx | `sandbox; …`, `Content-Disposition: attachment` | name, size and buttons; never shown |

Every response also sets `nosniff`, `no-store`, `Referrer-Policy: no-referrer` and
`Cross-Origin-Resource-Policy: same-origin`. SVG is download-only because it can carry script.

The extension alone picks the row, and `nosniff` holds the browser to it: HTML that is named
`x.mp4` is a video that does not play, never a page.

### Passing a file on

In the iPhone home-screen app a link to a file replaces the whole app by the file page of iOS,
which has no way back. So there no link to a file is followed, and "Open in tab" and Save are hidden.
The viewer shows the file, or its name and size, and fetches it into memory. When it is there, a
Share button appears for the share sheet (Save to Files, Save Video): iOS opens that sheet only on a
tap that did not have to wait. At most 30 MiB, the server's own limit; a larger file has no button
on its card. Back and Escape stop the fetch and drop the copy.

A browser with a share sheet that is not the home-screen app gets Save beside Share. One without
(most desktops) downloads a `download` type at once, as before; for video and audio it gets Save.

A player asks for more of the file as it goes, also after the ticket's 2 minutes. The viewer then
opens the file again, with every check, and continues at the same place.

### Why scripts are allowed in HTML

The motivating file (the DrawPal blind sheet) is useless without its script: it scores into
`localStorage` and exports JSON through a blob download. The CSP `sandbox` directive (without
`allow-same-origin`) gives the document an opaque origin even when the URL is opened top-level.

- **What the page cannot reach:**
  - deck-remote's `localStorage`, where the bearer lives, or any cookie.
  - The parent DOM.
  - Same-origin API requests: `connect-src 'none'` blocks fetch, XHR and WebSocket.
  - Forms, popups, modal dialogs (no `allow-modals`: a native alert/prompt would look as if it
    came from the deck-remote host) and top navigation.
- **Network: not closed.** `connect-src 'none'` stops fetch/XHR/WebSocket, but no browser
  enforces a limit on navigation (`navigate-to` was never shipped). A script can navigate its
  own frame to an outside URL with data in it, and that is confirmed in Chrome and WebKit.
  What it can send is what it has: the file's own content, which the send already uploaded to
  Anthropic. `Referrer-Policy: no-referrer` keeps the ticket out of such a request. The viewer
  offers no "Open in tab" for HTML, so this stays inside the framed viewer; the raw URL
  itself, if opened top-level by hand, is still an opaque origin with the same limits.

### Storage and download bridge

In an opaque origin, reading `localStorage` throws, and the sheet reads it on its first script
line. The server injects a shim before the page's scripts (after `<head>`). The shim:

- replaces `localStorage` and `sessionStorage` with in-memory stores;
- seeds `localStorage` from `window.name` (the viewer sets the iframe name to `drs:<json>`) and
  posts each write to the parent;
- catches `a.download` clicks on blob URLs and posts the Blob to the parent.

The parent (`web/sentfile.js` `checkMessage`) accepts only these two message shapes, and only
from the viewer's own iframe.

- **Writes:** stored under `dr.sentfile.store:<path>`, keys up to 256 chars, at most 256 K chars
  per file and 1 M chars across all files (the least recently used file is evicted first;
  `dr.sentfile.index` records use). These share the origin quota with the app's token and
  prefs, so the app's own writes (`safeSet`) drop every sent-file store before they would fail.
- **Downloads:** up to 10 MiB, re-typed as `application/octet-stream` (whatever type the page
  chose), shown as a Save/Share bar, so the user's own tap provides the activation that iOS
  needs.

If the raw URL is opened top-level anyway, the shim keeps storage in memory only, and downloads
take the browser's native path.

## Not covered / opt-ins

- Files outside the doc roots (e.g. `/tmp`) show as `on <host>: <path> — outside the allowed
  roots`. To opt in, use `--sent-file-roots /tmp` (or `DECK_REMOTE_SENT_FILE_ROOTS`).
- Files over 30 MiB, unknown extensions and denylisted names show the reason and are never
  served.
- Subagent (sidechain) transcripts are not scanned.

## Files and texts of an ask (`tower_share.go`, `web/askshare.js`)

An ask in tower's overview can carry `share`: up to eight files (full path, sha256, size) or texts that the
operator passes on. The card shows Open, Copy and Share. The phone sends the ask, the place in the list and the
checksum it was shown, never a path. `readShare` reads the whole file (at most 30 MiB), compares the checksum and
sends what it read, both for `share/open` and for the link it gives (2 minutes, one file, this phone).

The list lifts the document viewer's roots and its words in file names, not `shareDenied`: only the home folder and
`/tmp`; no links, hidden folders, keys or databases. Who can write tower's overview can list a file, so the list
proves "unchanged since it was listed" and nothing else. Looking for passwords in the content is tower's job, when it
writes the ask.

## A go for a session on another machine (`tower_go.go`, `web/askgo.js`)

An ask can carry `go_page`: a session elsewhere, the one word it waits for, and an https link to a page which that
machine serves itself. The card shows how the session stands (tower's `scripts/go_look.py`) and the link. This server
sends no go and asks for no Face ID: the other machine does both. Only links to the address in `--tower-go-page` are
shown; without it there are none.
