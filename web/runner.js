// Runner mode v1 on the Tower tab (tower reports/runbang-runner-mode/interface.md; design §10/§10.1).
// A runner is a sequence ask compiled from a runner file; run/verify gives it a `runner` block. The
// sheet shows the file (path + sha8), the revision, every step (title, class, phone/laptop) and the
// prelude size, offers the existing Arm… flow when the runner needs an arm, then one Face ID starts
// runner mode (an elevation). While elevated: a banner, the pending gate with its buttons, the
// running step's output through the existing run stream, polling every 2 s with backoff, "End
// runner mode", and a screen wake lock while the sheet is visible.
//
// The pure models (sheetModel, gateView, banner, backoff, currentRun, decisionBody, Poller) are
// node-testable (runner.test.js); mount(deps) holds the DOM and is wired from app.js. Loaded after
// runbang.js, before app.js. Never a keystroke into a pane: decisions go to POST runner/gate with
// the gate's nonce, which only GET runner/gate carries (verify, readable by run:ro, never does).
(function (root) {
  'use strict';

  // A request without a clear answer may have worked (e.unsure, app.js api).
  const refusal = (e) => (e && e.unsure ? 'Not confirmed, it may have worked: ' : 'Refused: ');

  const RB = () => (typeof module !== 'undefined' && module.exports ? require('./runbang.js') : root.DeckRunBang);

  const POLL_MS = 2000;
  const POLL_MAX_MS = 30000;
  const START_WAIT_MS = 15000; // how long a gate that never answered yet may say no-loop: tower's loop is still starting
  // the runner's own "this elevation is over" answers: a result, unlike a dropped connection
  const OVER = new Set(['no-elevation', 'wrong-device', 'ended', 'expired', 'no-loop']);

  // refusals the Arm… flow fixes (the runner's prelude counts as a prog step under the arm)
  const ARM_FIX = (refused) => /^arm-/.test(String(refused || '')) || refused === 'runner-prelude-unarmed';
  const SENT = "Sent to the script's terminal.";
  const NOT_SENT = 'It was not sent. Type it again.';
  const UNKNOWN_END = 'How it ended is not known.';
  const sha8 = (s) => String(s || '').slice(0, 8);
  const STOP_WAIT_MS = 20000; // the script gets 10 seconds, then the kernel ends it: after this "Stopping…" is no longer the truth

  // --- runner files (kind "file": one signed file plus the files listed with it) ---
  // Ordinary words for what tower or deck-remote refuses. Used for runner files only: the older
  // runners keep their texts. An unknown code is shown as it is.
  const FILE_WORDS = {
    'runner-files-off': 'Runner files are switched off on this machine.',
    'runner-files-mode-changed': 'The setting for runner files changed after you opened this. Close it, open it again and look at the approval.',
    'setting-changed': 'The setting for runner files changed, so your approval no longer counts. Open the ask again and approve it again.',
    'runner-files-host': 'This file is for another machine.',
    'runner-files-report': 'The report of the session that read this file is gone, changed, or does not say ok for exactly these files. Tower has to have it read again and make a new ask.',
    'runner-files-no-copy': 'This machine cannot make the copy that was signed, so nothing runs.',
    'runner-files-no-group': 'This machine cannot keep together what the script starts, so a stop could miss something. Nothing runs.',
    'input-moved': 'The question changed before your answer came. Nothing was sent. Look, then type it again.',
    'input-wait': 'Not sent: the script has not said anything new since your last answer.',
    'input-ended': 'The script ended. Nothing was sent.',
    'input-stopping': 'The script was asked to stop, so it takes no answer any more. Nothing was sent.',
    'input-bad': 'Not sent: it has to be one line of at most 1000 bytes, without control characters.',
    'input-unsure': 'The terminal did not take all of it. Look at what the script says before you go on.',
    'runner-file-changed': 'A file changed after it was signed. Nothing runs; tower has to make a new ask.',
    'runner-file-missing': 'A signed file is gone or cannot be read. Nothing runs.',
    'runner-file-linked': 'The file or its folder is now a link to another place. Nothing runs.',
    'runner-file-irregular': 'One of the signed names is not an ordinary file. Nothing runs.',
    'runner-file-too-big': 'A file is larger than 5 MB. Nothing runs.',
    'no-such-file': 'This file is not in the signed list.',
    'runner-file-not-text': 'The file matches its checksum, but it is not text. Look at it on the laptop.',
    'runner-file-not-shown': 'This page shows an older version. Close it, reload the app and look again.',
    'runner-file-contradiction': 'The answer from tower contradicts itself. Nothing runs.',
    'runner-files-policy': 'Tower does not allow this file and gave no reason. Ask tower.',
    'runner-file-incomplete': 'Tower did not say everything about this file, so nothing runs.',
    'cap-run-prog': 'This needs a Vault login, and this phone may not use one here. Use the laptop.',
    'runner-kind': 'This phone does not know this kind of runner. Use the laptop.',
    // a tap on a screen that was already old; the next poll draws the present state
    ended: 'This had already ended when you tapped: the screen was old. It catches up in a moment.',
    'stale-nonce': 'This question was already answered or replaced when you tapped: the screen was old. Look again, then tap.',
    'no-elevation': 'This approval is gone: the screen was old. Open the ask again to see where it stands.',
    'wrong-device': 'This approval belongs to another device.',
    idle: 'Nothing was tapped for 15 minutes, so the approval ended. Open the ask again and approve it again.',
    'no-loop': 'Tower is no longer running this file here. Open the ask again to see where it stands.',
    'word-mismatch': 'The word does not match. Nothing was done: type it again.',
    'runner-file-no-skip': 'A runner file is one step: there is nothing to skip. Run it or quit.',
    'look-first': 'The last start did not end well, and nobody confirmed that a second run is safe. Look first: tower finds out what happened and makes a new ask.',
    'spawn-failed': 'This machine could not start it. Nothing ran. The approval is closed: open the ask again to try once more. If it says this again, tower has to look.',
    complete: 'This ask is finished: the file ran, or you skipped it. Another start needs a new ask.',
    skipped: 'This ask is finished: you skipped the file. Another start needs a new ask.',
    'seq-busy': 'This file is running now.',
    'already-elevated': 'This file is already open on another device. End it there first.',
    'seq-rev-changed': 'The ask was signed again after you opened it. Close it and look again.',
    'not-open': 'This ask is no longer open.',
    expired: 'The time for this approval is over. Open the ask again and approve it again.',
  };
  // how an approval ended (tower elev.py REASONS), where the code alone would not tell the operator
  const END_WORDS = {
    'setting-changed': FILE_WORDS['setting-changed'],
    expired: FILE_WORDS.expired,
    idle: 'Nothing was tapped for 15 minutes, so the approval ended. Open the ask again and approve it again.',
    refused: 'Tower refused the start after your tap. Open the ask again: the sheet says why.',
    error: 'Something went wrong at tower and the approval ended. Open the ask again to see where it stands.',
  };
  function fileWords(code) {
    const c = String(code || '');
    if (Object.prototype.hasOwnProperty.call(FILE_WORDS, c)) return FILE_WORDS[c];
    if (/^sig-/.test(c)) return 'The signature is not valid (' + c.slice(4) + '). Tower has to sign it again.';
    return 'Tower refused this (' + (c || 'no reason given') + '). Ask tower what it means.';
  }
  const RERUN_WORDS = {
    no: 'not known to be safe: after a failure you look first',
    safe: 'safe: it may run again after a failure',
    checkpoints: 'safe: it goes on after the last finished part',
  };
  // which copy runs (signed, and part of the checksum the reader approved)
  const COPY_WORDS = {
    locked: 'Locked copy: nobody can change it while it runs. sudo does not work in it.',
    private: 'Private copy: sudo works. A session on HOST that cheats could change it during the run.',
  };
  const MODE_WORDS = { faceid: 'Face ID', vault: 'Face ID and a Vault login' };
  // hiddenParts(line) -> [{esc, s}] as runbang.js visibleParts, with all that cannot be seen: every
  // control, format, private or unassigned character, every space but the ordinary one, fillers.
  const HIDDEN = /(?![ \t])[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/u;
  // Letters that pass for other ones: scripts that share shapes with Latin, the Latin extras that
  // pass for plain letters, and compatibility forms (fullwidth, mathematical) of letters and digits.
  const LOOKALIKE = /[\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Armenian}\p{Script=Cherokee}\p{Script=Coptic}\p{Script=Lisu}\u0131\u017F\u0250-\u02AF\u1D00-\u1D7F]/u;
  function lookalike(ch) {
    if (ch < '\u0080') return false;
    if (LOOKALIKE.test(ch)) return true;
    const plain = ch.normalize('NFKC');
    return plain !== ch && (/[A-Za-z0-9]/.test(plain) || (ch >= '\uFF01' && ch <= '\uFF5E'));
  }
  // an accent on top of an accent: a combining mark after another one, or after an accented letter
  const stacked = (ch, before) => /\p{M}/u.test(ch) && /\p{M}/u.test(before.normalize('NFD'));
  function hiddenParts(line) {
    const out = [];
    let before = '';
    for (const ch of line) {
      const hidden = HIDDEN.test(ch);
      const mark = !hidden && stacked(ch, before);
      const esc = hidden || mark || lookalike(ch);
      const code = '⟨U+' + ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0') + '⟩';
      // a look-alike stays readable with its code behind it; the others show as their code only
      const s = !esc ? ch : hidden || mark ? code : ch + code;
      before = ch;
      if (out.length && !esc && !out[out.length - 1].esc) out[out.length - 1].s += s;
      else out.push({ esc, s });
    }
    return out;
  }
  const HEX64 = /^[0-9a-f]{64}$/;
  const NAME = /^[A-Za-z0-9_][A-Za-z0-9._+-]{0,127}$/;
  const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

  // sourceKind(rn) -> 'old' (a source of exactly path and sha256) | 'file' | 'unknown'
  function sourceKind(rn) {
    const src = rn.source;
    if (!own(src, 'kind') && !rn.kind) return Object.keys(src).every((k) => k === 'path' || k === 'sha256') ? 'old' : 'unknown';
    return rn.kind === 'file' && src.kind === 'file' && src.v === 2 ? 'file' : 'unknown';
  }

  // the keys of a signed file source (tower_runner_file.go runnerFileSource refuses any other)
  const KNOWN = { source: ['kind', 'v', 'copy', 'host', 'path', 'sha256', 'interpreter', 'args', 'files', 'about', 'rerun'],
    about: ['goal', 'eta', 'asks', 'reader', 'report', 'undo'], report: ['path', 'sha256'], file: ['name', 'sha256', 'size'] };
  function unknownFields(src) {
    const out = [];
    const look = (o, known, at) => {
      if (o && typeof o === 'object') Object.keys(o).forEach((k) => { if (!known.includes(k)) out.push(at + hiddenParts(k.slice(0, 40)).map((p) => p.s).join('')); });
    };
    look(src, KNOWN.source, '');
    look(src.about, KNOWN.about, 'about.');
    look(src.about && src.about.report, KNOWN.report, 'about.report.');
    (Array.isArray(src.files) ? src.files : []).forEach((x) => look(x, KNOWN.file, 'files.'));
    return [...new Set(out)];
  }

  function sizeText(n) { return n < 1024 ? n + ' bytes' : (n / 1024).toFixed(1) + ' KB (' + n + ' bytes)'; }

  // fileModel(rn) -> everything the sheet of a runner file shows, from verify's runner block only,
  // plus `missing`: the names of what verify did not give. One missing name blocks Run.
  function fileModel(rn) {
    const src = rn.source;
    const obj = (o) => (o && typeof o === 'object' ? o : {});
    const about = obj(src.about);
    const report = obj(about.report);
    const policy = obj(rn.policy);
    const missing = [];
    const text = (name, v) => { if (typeof v === 'string' && v.trim()) return v; missing.push(name); return ''; };
    const word = (name, v, words) => { if (typeof v === 'string' && own(words, v)) return words[v]; missing.push(name); return ''; };
    const f = {
      command: text('command', rn.line), host: text('machine', src.host),
      goal: text('goal', about.goal), eta: text('how long', about.eta), asks: text('what it asks', about.asks),
      reader: text('who read it', about.reader), report: text("reader's report", HEX64.test(report.sha256) ? report.path : ''), undo: text('the way back', about.undo),
      rerun: word('second run', src.rerun, RERUN_WORDS), approval: word('Face ID or Vault', rn.mode, MODE_WORDS), mode: rn.mode,
      copy: word('which copy', src.copy, COPY_WORDS).replace('HOST', String(src.host || 'this machine')), path: text('path', src.path), sha256: HEX64.test(src.sha256) ? src.sha256 : '', files: [], missing,
    };
    if (!f.sha256) missing.push('checksum');
    if (src.interpreter !== 'python3' && src.interpreter !== 'bash') missing.push('interpreter');
    if (!Array.isArray(src.args)) missing.push('arguments');
    const files = Array.isArray(src.files) ? src.files : [];
    const good = (x) => x && typeof x === 'object' && NAME.test(x.name) && HEX64.test(x.sha256) && Number.isSafeInteger(x.size) && x.size >= 0 && x.size <= 5 << 20;
    if (typeof rn.look_first !== 'boolean') missing.push('last start');
    if (typeof rn.needs_arm !== 'boolean') missing.push('Vault login');
    if (!files.length || files.length > 10 || !files.every(good) || new Set(files.map((x) => x.name)).size !== files.length) missing.push('files');
    else {
      f.files = files.map((x) => ({ name: x.name, sha256: x.sha256, size: sizeText(x.size) }));
      if (f.path && !f.path.endsWith('/' + files[0].name)) missing.push('path');
    }
    const unknown = unknownFields(src);
    if (unknown.length) f.unknown = unknown;
    f.refused = policy.ok !== true ? String(policy.code || 'runner-files-policy') : rn.file !== 'ok' ? String(rn.file || 'runner-file-changed')
      : rn.look_first === true ? 'look-first' : '';
    if (!f.refused && !missing.length) {
      if (src.host !== rn.here) f.refused = 'runner-files-host';
      else if (rn.needs_arm !== (rn.mode === 'vault')) f.refused = 'runner-file-contradiction';
    }
    return f;
  }

  // sheetModel(top, askId[, caps {prog}]) -> the runner sheet's model from one run/verify response (caps.prog false:
  // an arm-needing runner is not startable on this phone):
  // { ok, why, title, source: {path, sha8}, rev, steps: [{index, title, class, where}], preludeLines,
  //   needsArm, armState, offerArm, startable, resume, elevation }
  // offerArm: the runner needs an arm this revision lacks (the sheet offers Arm…); resume: this
  // phone's own live elevation (deck-remote restarted, or the sheet was closed): go straight to it.
  function sheetModel(top, askId, caps) {
    const bad = (why) => ({ ok: false, why, steps: [] });
    if (!top || typeof top !== 'object') return bad('no answer from the runner');
    if (top.ask !== askId) return bad('verify names another ask');
    const rn = top.runner;
    // Tower leaves the runner block out when the signature does not hold: say that, not "not a runner".
    if (!rn && top.seq && top.seq.sig && top.seq.sig !== 'ok') return bad(fileWords('sig-' + top.seq.sig));
    if (!rn || typeof rn !== 'object' || !rn.source) return bad('This ask is not a runner (verify has no runner block): use the per-step Run.');
    const kind = sourceKind(rn);
    if (kind === 'unknown') return bad(fileWords('runner-kind'));
    const seq = top.seq && typeof top.seq === 'object' ? top.seq : {};
    const items = Array.isArray(top.items) ? top.items : [];
    const titles = new Map((Array.isArray(seq.steps) ? seq.steps : []).map((s) => [s.index, s.title || '']));
    const laptop = new Set(Array.isArray(rn.laptop_steps) ? rn.laptop_steps : []);
    const phone = new Set(Array.isArray(rn.phone_steps) ? rn.phone_steps : []);
    const steps = items.map((it) => ({
      index: it.index, title: titles.get(it.index) || '', class: it.class || '?',
      where: laptop.has(it.index) ? 'laptop' : phone.has(it.index) ? 'phone' : '?',
      run: it.run && typeof it.run === 'object' ? it.run : null,
    }));
    const armState = (seq.arm && seq.arm.state) || 'missing';
    const el = rn.elevation && typeof rn.elevation === 'object' ? rn.elevation : { state: 'none' };
    // an approval can run out or be ended elsewhere while its script still runs: that is still this phone's to stop
    const runs = !!rn.gate && (!!rn.gate.running || (rn.gate.loop === 'silent' && seq.state === 'running'));
    const still = el.state === 'elevated' || (['expired', 'ended', 'idle'].includes(el.state) && kind === 'file' && runs);
    const mine = still && !!el.device && el.device === top.arm_device;
    const out = {
      ok: true, why: '', title: seq.title || askId,
      source: { path: rn.source.path || '', sha8: sha8(rn.source.sha256) },
      rev: seq.rev || '', steps, preludeLines: rn.prelude_lines || 0, pointer: seq.pointer,
      prelude: typeof rn.prelude === 'string' ? rn.prelude : null, cd: typeof rn.cd === 'string' ? rn.cd : null,
      needsArm: !!rn.needs_arm, armState, offerArm: false, startable: false, resume: mine, elevation: el,
    };
    if (kind === 'file') {
      const f = out.file = fileModel(rn);
      if (mine) return out;
      if (seq.sig !== 'ok') { out.why = fileWords('sig-' + (seq.sig || 'missing')); return out; }
      if (f.unknown) {
        out.why = 'You cannot run this: tower sent a field this phone does not know (' + f.unknown.slice(0, 3).join(', ') + (f.unknown.length > 3 ? ', …' : '') + '). Use the laptop.';
        return out;
      }
      if (f.refused) { out.why = fileWords(f.refused); return out; }
      if (f.missing.length) { out.why = 'You cannot run this: tower did not say everything. Missing: ' + f.missing.join(', ') + '.'; return out; }
    }
    if (rn.file && rn.file !== 'ok') { out.why = 'The runner file no longer matches its signed sha256 (' + rn.file + '): re-sign it on the laptop.'; return out; }
    if (seq.sig !== 'ok') { out.why = 'The sequence signature is ' + (seq.sig || 'missing') + ': re-sign it on the laptop.'; return out; }
    if (!/^[0-9a-f]{16}$/.test(out.rev)) { out.why = 'verify reports no revision for this runner'; return out; }
    if (el.state === 'elevated') {
      if (!mine && out.file) {
        const who = typeof top.runner_device === 'string' && top.runner_device ? top.runner_device : 'another phone';
        out.why = (seq.state === 'running' ? 'Running, started from ' : 'Approved, but not started yet, on ') + hiddenParts(who.slice(0, 60)).map((p) => p.s).join('') + '.';
      } else if (!mine) out.why = 'Runner mode is on from another device (' + (el.device || '?') + '): end it there or at the laptop.';
      return out;
    }
    if (out.file && seq.state === 'running') { out.why = fileWords('seq-busy'); return out; }
    if (out.file && out.needsArm && caps && caps.prog === false) { out.why = fileWords('cap-run-prog'); return out; }
    if (out.needsArm && caps && caps.prog === false) {
      out.why = 'This runner has steps that need the Vault arm, and this phone lacks the run:prog capability: run it at the laptop.';
      return out;
    }
    if (out.needsArm && armState !== 'armed') {
      out.offerArm = true;
      out.why = out.file ? 'First a Vault login: it approves exactly this version of the file, for 4 hours.' : 'This runner needs a Vault-signed arm of its revision first (arm-' + armState + ').';
      return out;
    }
    if (out.file && (seq.complete === true || seq.state === 'complete' || seq.pointer === null)) { out.why = fileWords(steps[0] && steps[0].run && steps[0].run.state === 'skipped' ? 'skipped' : 'complete'); return out; }
    if (seq.state === 'complete' || seq.pointer === null) { out.why = 'Every step ran or was skipped: nothing left for runner mode.'; return out; }
    out.startable = true;
    return out;
  }

  // gateView(g) -> null (nothing pending) | { kind, step, attempt, title, class, buttons: [{decision, label, primary}], word, wordLen, note }
  // per the interface: run → run|skip|quit; failed → retry|skip|quit; word → run (with the retyped
  // word)|skip|quit; laptop → skip|quit ("do it at the laptop, or Skip"). An unknown kind: quit only.
  // before: the run that went before this gate. One he stopped himself is no failure.
  function gateView(g, before) {
    if (!g || g.pending !== true) return null;
    const b = (decision, label, primary) => ({ decision, label, primary: !!primary });
    // body: the step's exact text, control/format characters already ⟨U+XXXX⟩ (tower); drawn with textContent only
    const v = { kind: g.kind, step: g.step, attempt: g.attempt || 1, title: g.title || '', class: g.class || '', buttons: [], word: false, wordLen: 0, note: '',
      body: typeof g.body === 'string' ? g.body : null, sha8: typeof g.sha256 === 'string' ? g.sha256.slice(0, 8) : '' };
    switch (g.kind) {
      case 'run':
        v.buttons = [b('run', 'Run', true), b('skip', 'Skip'), b('quit', 'Quit')];
        break;
      case 'failed':
        v.note = before && before.killed === 'stopped' ? '' : 'The last attempt failed.';
        if (typeof g.word_len === 'number') { // a failed destructive step: Retry needs the word again
          v.word = true;
          v.wordLen = g.word_len;
          v.note += (v.note ? ' ' : '') + 'Destructive step: retype its word to retry.';
        }
        v.buttons = [b('retry', 'Retry', true), b('skip', 'Skip'), b('quit', 'Quit')];
        break;
      case 'word':
        v.word = true;
        v.wordLen = typeof g.word_len === 'number' ? g.word_len : 0;
        v.note = 'Destructive step: retype its word to run it.';
        v.buttons = [b('run', 'Run', true), b('skip', 'Skip'), b('quit', 'Quit')];
        break;
      case 'laptop':
        v.note = 'Laptop step: do it at the laptop, or Skip.';
        v.buttons = [b('skip', 'Skip'), b('quit', 'Quit')];
        break;
      case 'look-first': // a runner file that did not end well and is not known to be safe to run again: no Retry
        v.note = fileWords('look-first');
        v.buttons = [b('quit', 'Quit')];
        break;
      default:
        v.note = 'Unknown gate kind ' + g.kind + ': answer it at the laptop, or Quit.';
        v.buttons = [b('quit', 'Quit')];
    }
    if (Array.isArray(g.decisions)) v.buttons = v.buttons.filter((x) => g.decisions.includes(x.decision));
    return v;
  }

  // decisionBody(elevation, gate, decision, word) -> the POST runner/gate body, or throws with a
  // message for the sheet. Checks only what the phone can: the decision is one the gate offers, and a
  // word gate's run carries 1..64 printable characters. The runner checks the rest (nonce, word).
  function decisionBody(elevation, gate, decision, word) {
    const v = gateView(gate);
    if (!v) throw new Error('no gate is pending');
    if (!v.buttons.some((x) => x.decision === decision)) throw new Error(decision + ' is not offered at this gate');
    if (!/^[0-9a-f]{32}$/.test(String(gate.nonce || ''))) throw new Error('the gate carries no nonce: reload');
    const body = { elevation, nonce: gate.nonce, decision };
    if (v.word && (decision === 'run' || decision === 'retry')) {
      const w = String(word == null ? '' : word);
      if (!/^[\x21-\x7e]{1,64}$/.test(w)) throw new Error('retype the word (up to 64 printable characters, no spaces)');
      body.word = w;
    }
    return body;
  }

  // currentRun(gate, top) -> {step, id} | null: the step whose output to stream. The gate poll's
  // `running` wins; else a step verify reports running.
  function currentRun(gate, top) {
    if (gate && gate.running && typeof gate.running.id === 'string' && Number.isInteger(gate.running.step)) return { step: gate.running.step, id: gate.running.id };
    for (const it of (top && Array.isArray(top.items) ? top.items : [])) {
      if (it.run && it.run.state === 'running' && typeof it.run.id === 'string') return { step: it.index, id: it.run.id };
    }
    return null;
  }

  const clock = (sec) => { const d = new Date(sec * 1000); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };

  // askView(running) -> null (an older runner, or nothing to type into) | what the sheet shows of a script that runs, from the gate poll
  // (tower live.py question). It says "waiting for your code" only when tower saw a hidden question that stands still; a terminal nobody
  // can read, or an unfinished line, "may be asking". Not said to be visible = dots. over: the approval was ended (elsewhere, or in another tab), so he can only stop it.
  function askView(running) {
    const q = running && running.input;
    if (!q || typeof q !== 'object' || !/^[0-9a-f]{32}$/.test(String(q.ticket || ''))) return null;
    const over = running.approval === 'ended';
    const quiet = q.state === 'none', open = q.open === true && !over, asks = open && !quiet;
    const times = Number.isFinite(running.since) && Number.isFinite(running.until);
    return {
      head: over ? 'The approval was ended. The script goes on.' : asks && q.state === 'waits' ? 'Waiting for your code.' : asks ? 'Running. It may be asking something.'
        : times ? 'Running since ' + clock(running.since) + '. Stops by itself at ' + clock(running.until) + '.' : 'Running.',
      until: (asks || over) && times ? 'Stops by itself at ' + clock(running.until) + '.' : '', waits: asks && q.state === 'waits',
      text: typeof q.text === 'string' ? q.text.slice(0, 400) : '', type: q.secret === false ? 'text' : 'password', fold: quiet, open, over, stop: Number.isFinite(q.stop) ? q.stop * 1000 : 0,
      ticket: q.ticket, last: typeof q.last === 'string' ? q.last : '', run: running.id,
    };
  }

  // fileEnd(run, host) -> how the last start of a script file ended, in one or two sentences.
  function fileEnd(run, host, now) {
    if (!run || run.state !== 'done') return '';
    const left = Number.isInteger(run.left) && run.left > 0 ? ' ' + run.left + (run.left === 1 ? ' program' : ' programs') + ' may still run.' : '';
    const tail = left + ' It may be half done.' + (run.cut ? ' What ran under sudo was cut off without cleaning up.' : '');
    if (run.stale) return 'Lost: look first. Nobody knows how it ended.';
    if (run.killed === 'stopped') return RB().stopWords(run, now);
    if (run.killed === 'timeout') return 'Stopped: over its time limit.' + tail;
    if (run.killed === 'output-cap') return 'Stopped: it printed too much.' + tail;
    if (run.killed) return 'Something went wrong while it ran.' + tail;
    if (run.rc !== 0) return 'Ended with an error (' + run.rc + ').';
    if (!RB().goodRuns([run])) return '';
    const at = RB().when(run, now);
    // the only place that may say so: this ask is one script file, and it ran to its end
    return '✓ Ran' + (host ? ' on ' + host : '') + (at ? ' ' + at : '') + '. Tower has not closed this ask yet. Nothing left to run.';
  }

  // banner(m, gate, conn) -> one line: "Runner <title> · step k/n · ends HH:MM (idle HH:MM)", his own time + the connection state.
  function banner(m, gate, conn) {
    const n = m.steps.length;
    let k = null;
    if (gate && Number.isInteger(gate.step)) k = gate.step;
    else if (gate && gate.running && Number.isInteger(gate.running.step)) k = gate.running.step;
    else if (Number.isInteger(m.pointer)) k = m.pointer;
    const el = m.elevation || {};
    const parts = [m.file ? m.title : 'Runner ' + m.title];
    if (conn && conn.over) return parts.concat(conn.word || 'over').join(' · '); // nothing waits and nothing runs out any more
    const asks = m.file && gate && !gate.pending ? askView(gate.running) : null;
    if (asks) return parts.concat(conn && conn.reconnecting ? 'reconnecting…' : conn && conn.stopping ? 'stopping' : asks.waits ? 'waiting for your code' : 'running').join(' · ');
    if (k !== null && !m.file) parts.push('step ' + (k + 1) + '/' + n);
    if (el.exp) parts.push('ends ' + clock(el.exp) + (el.idle_exp ? ' (idle ' + clock(el.idle_exp) + ')' : ''));
    if (conn && conn.reconnecting) parts.push('reconnecting…');
    else if (gate && gate.pending) parts.push(conn && conn.looking ? 'looking…' : 'waiting for you');
    return parts.join(' · ');
  }

  // cleanComplete(reason, top) -> true when the runner ended because every step ran (reason from
  // Poller: "ended (complete)") AND verify shows each step's latest run done with rc 0.
  function cleanComplete(reason, top) {
    if (!/^ended \(complete\)$/.test(String(reason || ''))) return false;
    const items = top && Array.isArray(top.items) ? top.items : [];
    return items.length > 0 && items.every((it) => it && RB().runOk(it.run));
  }

  const goesOn = (m) => (m.file ? 'A script' : 'A step') + ' that has started goes on to its end.';

  // lost(m, reason) -> tower's loop is gone while a script file may have run: nobody knows how it ended, so no other word may stand beside it.
  const lost = (m, reason) => !!m.file && reason === 'no-loop';

  // ranOut(run) -> true when it is known that this run of a script ended. "Stale" is not: nobody saw its end.
  const ranOut = (run) => !!run && run.state === 'done' && !run.stale;

  // endView(m, reason, top, ended) -> { word, text } for the view after the end: word goes in the bar, text says what happened.
  // ended: it is known that the script of a runner file is over, so nothing "goes on".
  function endView(m, reason, top, ended) {
    const items = top && Array.isArray(top.items) ? top.items : [];
    if (cleanComplete(reason, top)) return { word: 'done', text: m.file ? 'Done: the script ran to its end (rc 0).' : 'Done: every step ran (rc 0).' };
    const run = (items[0] && items[0].run) || {};
    if (m.file && /^ended \(complete\)$/.test(String(reason || '')) && run.state === 'skipped') {
      return { word: 'skipped', text: run.attempt > 1 ? 'Skipped. An earlier attempt did start and did not end well: it may be half done.' : 'Skipped: the script did not run.' };
    }
    const code = (String(reason || '').match(/^(?:ended \()?([a-z-]+)\)?$/) || [])[1];
    const end = m.file && code;
    // the end of an approval does not stop what runs; after these endings nothing can be running
    const on = ['refused', 'setting-changed', 'quit', 'complete'].includes(code) || (m.file && ended && code !== 'no-loop') ? ''
      : end === 'no-loop' ? ' A script that was running may have stopped halfway.' // it dies with tower's loop (bwrap --die-with-parent)
        : ' ' + goesOn(m);
    const note = String((top && top.runner && top.runner.elevation && top.runner.elevation.note) || '');
    if (end === 'refused' && (own(FILE_WORDS, note) || /^sig-[a-z0-9-]{1,30}$/.test(note))) return { word: 'over', text: 'Nothing started after your tap. ' + fileWords(note) };
    if (end === 'no-loop') return { word: 'over', text: 'Lost: look first. Open the ask again.' + on };
    if (end && own(END_WORDS, end)) return { word: 'over', text: END_WORDS[end] + on };
    return { word: 'over', text: 'Runner mode is over' + (reason ? ': ' + reason : '') + '.' + (reason === 'no-loop' ? ' Open the ask again.' : '') + on };
  }

  // backoff(fails) -> ms until the next poll: 2 s, then doubling to 30 s while errors repeat.
  function backoff(fails) {
    if (!fails) return POLL_MS;
    return Math.min(POLL_MAX_MS, POLL_MS * Math.pow(2, Math.min(fails, 5)));
  }

  // Poller: one tick = GET runner/gate + GET run/verify. deps.gate() / deps.verify() return the JSON
  // or throw (Error with .status and .data, as app.js's api() does). tick() resolves to the next
  // delay in ms, or null when the elevation is over (the runner said so). A network error or a 5xx
  // never ends anything: deck-remote may be restarting; the state says reconnecting and the delay
  // backs off. `no-loop` before the first answer of the gate: tower's loop may still be starting, so
  // only the asking is repeated, for at most START_WAIT_MS and while verify says this same approval
  // (deps.elevation) is on. While the gate shows a script file that runs, neither the end of its approval nor a closed ask
  // ends the view (conn.closed): he can still stop it. onUpdate({gate, top, conn: {reconnecting, waiting, fails, over, reason, closed}}).
  class Poller {
    constructor(deps) { this.deps = deps; this.fails = 0; this.over = false; this.reason = ''; this.gate = null; this.top = null; this.answered = false; this.since = null; }
    // starting(): ms until the next try while the loop may still come, or 0 when the wait is over
    async starting() {
      if (this.answered) return 0;
      const now = (this.deps.now || Date.now)();
      if (this.since === null) this.since = now;
      const left = this.since + START_WAIT_MS - now;
      if (left <= 0) return 0;
      try {
        const t = await this.deps.verify();
        const el = (t && t.runner && t.runner.elevation) || {};
        if (el.state !== 'elevated' || !el.id || el.id !== this.deps.elevation) return 0;
        this.top = t;
      } catch (e) { if (e && e.status === 404) return 0; /* else a dropped connection: not a result */ }
      return Math.min(POLL_MS, left);
    }
    async tick() {
      if (this.over) return null;
      let reason = '';
      let wait = 0;
      let closed = false;
      const script = () => (this.gate && !this.gate.pending ? askView(this.gate.running) : null);
      try {
        this.gate = await this.deps.gate();
        this.answered = true;
        try { this.top = await this.deps.verify(); } catch (e) { if (!(e && e.status === 404 && script())) throw e; closed = true; }
        this.fails = 0;
        const el = (!closed && this.top && this.top.runner && this.top.runner.elevation) || {};
        if (el.state && el.state !== 'elevated' && !script()) { this.over = true; reason = el.state + (el.reason ? ' (' + el.reason + ')' : ''); }
      } catch (e) {
        const refused = e && e.status === 403 && e.data && e.data.refused;
        if (refused === 'no-loop') wait = await this.starting();
        if (wait) this.fails = 0;
        else if (refused && OVER.has(refused)) {
          this.over = true; reason = refused;
          // The gate answered first and refused: verify was never read this tick, so `top` is the last
          // tick's. Read it once more for the end reason ("ended (complete)") and the final step results;
          // if it still says elevated (or fails) the gate's refusal stands. So does a loop that is gone while nobody saw its script end.
          const was = refused === 'no-loop' && script();
          try {
            const t2 = await this.deps.verify();
            const e2 = (t2 && t2.runner && t2.runner.elevation) || {};
            const lost = was && !(t2.items || []).some((it) => it.run && it.run.id === was.run && ranOut(it.run));
            if (e2.state && e2.state !== 'elevated') { this.top = t2; if (!lost) reason = e2.state + (e2.reason ? ' (' + e2.reason + ')' : ''); }
          } catch (e2) { if (e2 && e2.status === 404 && !was) reason = 'the ask is closed'; /* else keep the gate's refusal */ }
        }
        else if (e && e.status === 404) { this.over = true; reason = 'the ask is closed'; } // verify: no longer open (a restart never answers 404)
        else this.fails++;
      }
      if (this.over) this.reason = reason;
      const conn = { reconnecting: this.fails > 0, waiting: wait > 0, fails: this.fails, over: this.over, reason, closed };
      if (this.deps.onUpdate) this.deps.onUpdate({ gate: this.gate, top: this.top, conn });
      return this.over ? null : wait || backoff(this.fails);
    }
  }

  // --- DOM ----------------------------------------------------------------------------------------
  // mount(deps) -> { open(askId) }. deps: { api, el, authHeaders, toast, openArmSheet, loadTower, R }
  // with R = DeckRunBang (requestOptions, credentialJSON, parseSSE, runState, visibleParts).
  function mount(deps) {
    const { api, el, toast } = deps;
    const R = deps.R;
    let last = null; // a runner that ended well while its view was hidden: the pill still opens its output
    let live = null; // the one runner-mode view: {askId, elevation, poller, timer, sheet, back, bannerEl, ...}

    async function wakeOn(v) {
      if (!(typeof navigator !== 'undefined' && navigator.wakeLock && navigator.wakeLock.request)) return;
      try { v.wake = await navigator.wakeLock.request('screen'); } catch (_) { v.wake = null; /* not allowed now: fine */ }
      if (v.over || !v.back.isConnected) wakeOff(v); // granted too late
    }
    function wakeOff(v) { try { if (v.wake) v.wake.release(); } catch (_) { /* gone */ } v.wake = null; }

    async function faceID(askId, rev, file, shown) {
      if (!(window.PublicKeyCredential && navigator.credentials)) throw new Error('no passkeys here (needs the https tailnet URL)');
      const ch = await api('POST', '/api/rc/tower/runner/challenge', Object.assign({ ask: askId, rev }, file ? { source_sha256: file.sha256, mode: file.mode } : {}));
      if (!shown()) throw new Error('closed'); // Cancel came before the answer: do not ask for Face ID any more
      const cred = await navigator.credentials.get({ publicKey: R.requestOptions(ch.options) });
      if (!cred) throw new Error('Face ID cancelled');
      return R.credentialJSON(cred);
    }

    function fact(box, k, v) {
      const d = el('div', 'rbfact');
      d.setAttribute('data-rm', 'fact-' + k);
      d.append(el('span', 'rbk', k), el('span', 'rbv', v));
      box.append(d);
    }

    // preludeBlock: the prelude in full before Face ID, open the first time this phone sees this
    // revision's prelude (localStorage), collapsible after.
    function preludeBlock(askId, m) {
      const KEY = 'deckRunnerPreludeSeen';
      let seen = {};
      try { seen = JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch (_) { seen = {}; }
      const id = askId + '@' + m.rev;
      const det = el('details', 'rmprelude');
      det.setAttribute('data-rm', 'prelude');
      det.open = !seen[id];
      det.append(el('summary', 'rbnote', 'prelude (' + m.preludeLines + ' lines, runs before every step)'));
      const pre = el('pre', 'rbline rmcode');
      pre.textContent = m.prelude;
      det.append(pre);
      try {
        seen[id] = Date.now();
        const keep = Object.keys(seen).sort((a, b) => seen[b] - seen[a]).slice(0, 50);
        localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(keep.map((k) => [k, seen[k]]))));
      } catch (_) { /* a convenience */ }
      return det;
    }

    // draw: text as text nodes, invisible characters as ⟨U+XXXX⟩, line breaks kept. Never HTML.
    function draw(box, text) {
      String(text).split('\n').forEach((ln, i) => {
        if (i) box.append(document.createTextNode('\n'));
        hiddenParts(ln).forEach((p) => box.append(p.esc ? el('span', 'rbesc', p.s) : document.createTextNode(p.s)));
      });
    }

    // drawLines: the text of a file, each line a numbered block, so that a wrapped line cannot pass for a new one
    function drawLines(box, text) {
      const lines = String(text).split('\n');
      if (lines[lines.length - 1] === '') lines.pop();
      box.style.setProperty('--ln', Math.max(2, String(lines.length).length) + 'ch'); // room for the longest number
      lines.forEach((ln, i) => {
        const row = el('span', 'rmln');
        draw(row, ln);
        if (i < lines.length - 1 || text.endsWith('\n')) row.append(document.createTextNode('\n'));
        box.append(row);
      });
    }

    // fileFacts: the sheet of a runner file. Only what verify gave; a missing part says so.
    function fileText(askId, m, name) {
      const q = '?ask=' + encodeURIComponent(askId) + '&rev=' + encodeURIComponent(m.rev) + '&name=' + encodeURIComponent(name);
      return api('GET', '/api/rc/tower/runner/text' + q);
    }
    // unreadable(askId, m) -> why there is no Start: a file this phone cannot show is not started from it.
    async function unreadable(askId, m) {
      for (const x of m.file.files) {
        try { await fileText(askId, m, x.name); } catch (e) {
          if (e.data && e.data.refused === 'runner-file-not-text') return x.name + ' is not text, so this phone cannot show it. Nothing starts from here: use the laptop.';
          return 'Could not read ' + x.name + ' (' + (e.data && e.data.refused ? fileWords(e.data.refused) : e.message || e) + '). Close this and open it again.';
        }
      }
      return '';
    }

    function fileFacts(askId, m, facts) {
      const f = m.file;
      const row = (k, v) => {
        const d = el('div', 'rbfact');
        d.setAttribute('data-rm', 'fact-' + k);
        const val = el('span', 'rbv');
        if (v) draw(val, v); else val.append(el('span', 'rbwarn', 'missing'));
        d.append(el('span', 'rbk', k), val);
        facts.append(d);
      };
      const cmd = el('pre', 'rbline');
      cmd.setAttribute('data-rm', 'command');
      draw(cmd, f.command || 'missing');
      facts.append(cmd);
      row('machine', f.host);
      row('goal', f.goal);
      row('takes', f.eta);
      row('asks you', f.asks);
      row('read by', f.reader);
      row('report', f.report);
      row('run again', f.rerun);
      row('way back', f.undo);
      row('copy', f.copy);
      row('approval', f.approval || (f.mode === 'off' ? 'switched off' : ''));
      facts.append(el('div', 'rbnote', 'This runs a file. Goal, time, questions and way back are the author\'s words. The script runs from a copy that holds only the signed files below, so it does not find its neighbours next to it. It can still reach everything you can reach on this machine.'));
      row('path', f.path);
      const reach = el('div', 'rbnote', 'The script can also read and change other files of this account; only the listed files are fixed.');
      reach.setAttribute('data-rm', 'reach');
      facts.append(reach);
      f.files.forEach((x, i) => {
        const box = el('div', 'rmfile');
        box.setAttribute('data-rm', 'file-' + i);
        const head = el('div', 'rmfilehead');
        const what = el('div', 'rmfilewhat');
        what.append(el('div', 'rmfilename', x.name), el('div', 'rbk', (i ? 'comes with it' : 'the file that starts') + ' · ' + x.size), el('div', 'rmsha', 'sha256 ' + x.sha256));
        const show = el('button', 'tbtn', 'Show text');
        show.setAttribute('data-rm', 'text-' + i);
        head.append(what, show);
        const pre = el('pre', 'rbline rmcode');
        pre.hidden = true;
        const msg = el('div', 'rbwarn');
        box.append(head, msg, pre);
        show.addEventListener('click', async () => {
          if (!pre.hidden) { pre.hidden = true; show.textContent = 'Show text'; return; }
          show.disabled = true;
          msg.textContent = '';
          pre.replaceChildren();
          try {
            const res = await fileText(askId, m, x.name);
            if (res.name !== x.name || res.sha256 !== x.sha256 || typeof res.text !== 'string') throw new Error('the answer is about another file');
            drawLines(pre, res.text);
            pre.hidden = false;
            show.textContent = 'Hide text';
          } catch (e) {
            msg.textContent = e.data && e.data.refused ? fileWords(e.data.refused) : 'No text: ' + (e.message || e);
          }
          show.disabled = false;
        });
        facts.append(box);
      });
      if (!f.files.length) row('files', '');
      row('list sha256', f.sha256);
    }

    function offerArm(askId, note, btns, close) {
      if (deps.canArm && deps.canArm()) {
        const arm = el('button', 'tbtn tprimary', 'Arm…');
        arm.addEventListener('click', () => { close(); deps.openArmSheet(askId, null); });
        btns.append(arm);
      } else note.textContent += ' This phone cannot arm (needs run:prog + prof:power): arm on the laptop.';
    }

    function stepList(m) {
      const box = el('div', 'rmsteps');
      box.setAttribute('data-rm', 'steps');
      m.steps.forEach((s) => {
        const row = el('div', 'rmstep');
        row.setAttribute('data-rm', 'step-' + s.index);
        const rs = s.run ? R.runState(s.run) : null;
        row.append(el('span', 'rmidx', String(s.index + 1)), el('span', 'rmtitle', s.title || '(untitled)'),
          el('span', 'trbcls trb-' + s.class, s.class), el('span', 'rmwhere rm-' + s.where, s.where === 'laptop' ? '💻 laptop' : s.where === 'phone' ? '📱 phone' : '?'));
        if (rs) row.append(el('span', 'rmrs trb-' + rs.tone, rs.glyph));
        box.append(row);
      });
      return box;
    }

    // open(askId): the runner sheet from a fresh run/verify.
    async function open(askId) {
      if (live && live.askId === askId) { show(live); return; }
      if (live) { toast('Runner mode', 'Runner mode is on for ' + live.askId + ': end it first.'); show(live); return; }
      const back = el('div', 'rbback');
      const sh = el('div', 'rbsheet');
      sh.setAttribute('data-rm', 'sheet');
      back.append(sh);
      const close = () => back.remove();
      back.addEventListener('click', (e) => { if (e.target === back) close(); });
      sh.append(el('div', 'rbtitle', 'Runner mode'));
      const facts = el('div', 'rbfacts', 'checking with the runner…');
      const note = el('div', 'rbnote', '');
      note.setAttribute('data-rm', 'note');
      const btns = el('div', 'rbbtns');
      const cancel = el('button', 'tbtn', 'Cancel');
      cancel.addEventListener('click', close);
      btns.append(cancel);
      sh.append(facts, note, btns);
      document.body.append(back);
      let top;
      let m;
      try {
        top = await api('GET', '/api/rc/tower/run/verify?ask=' + encodeURIComponent(askId));
        m = sheetModel(top, askId, { prog: !deps.canProg || deps.canProg() });
      } catch (e) { facts.textContent = 'check failed: ' + (e.message || e); return; }
      facts.textContent = '';
      if (!m.ok) { note.textContent = m.why; return; }
      if (m.file) {
        const title = sh.querySelector('.rbtitle');
        title.textContent = '';
        draw(title, m.title);
        if (m.resume) { close(); enter(askId, m.elevation.id, m); return; }
        fileFacts(askId, m, facts);
      } else {
      fact(facts, 'runner', m.title);
      fact(facts, 'file', m.source.path + ' · sha256 ' + m.source.sha8);
      fact(facts, 'revision', m.rev + ' · ' + m.steps.length + ' steps');
      fact(facts, 'prelude', m.preludeLines + ' line' + (m.preludeLines === 1 ? '' : 's') + ' (exports and helpers run before each step)');
      fact(facts, 'cd', m.cd === null ? '(none: the runner file\'s directory)' : m.cd);
      if (m.prelude !== null) facts.append(preludeBlock(askId, m));
      fact(facts, 'arm', m.needsArm ? (m.armState === 'armed' ? '✓ armed' : 'needs an arm (' + m.armState + ')') : 'not needed (ro/mut only)');
      sh.insertBefore(stepList(m), note);
      }
      if (m.resume) { close(); enter(askId, m.elevation.id, m); return; }
      if (m.offerArm) {
        note.textContent = m.why;
        offerArm(askId, note, btns, close);
        return;
      }
      if (!m.startable) {
        note.textContent = m.why;
        if (m.file) { note.className = 'rbwarn rmtop'; sh.insertBefore(note, facts); } // before the long list, not after it
        return;
      }
      if (m.file) {
        note.textContent = 'checking that this phone can show every file…';
        const why = await unreadable(askId, m);
        if (!back.isConnected) return;
        if (why) {
          note.textContent = why;
          note.className = 'rbwarn rmtop';
          sh.insertBefore(note, facts);
          return;
        }
      }
      note.textContent = m.file ? 'Face ID opens this file for this phone. It starts only when you tap Run after that.'
        : 'One Face ID starts runner mode for this revision (idle 15 min, at most 2 h). Each step still waits for your tap; laptop steps stay at the laptop.';
      const go = el('button', 'tbtn tprimary', 'Start with Face ID');
      go.setAttribute('data-rm', 'start');
      btns.append(go);
      go.addEventListener('click', async () => {
        go.disabled = true;
        go.textContent = 'Waiting for Face ID…';
        try {
          const assertion = await faceID(askId, m.rev, m.file, () => back.isConnected);
          const res = await api('POST', '/api/rc/tower/runner/start', Object.assign({ ask: askId, rev: m.rev, assertion }, m.file ? { mode: m.file.mode } : {}));
          close();
          m.elevation = { state: 'elevated', id: res.elevation, exp: res.exp, idle_exp: res.idle_exp };
          enter(askId, res.elevation, m);
        } catch (e) {
          const resume = e.data && e.data.elevation;
          if (resume) { close(); enter(askId, resume, m); return; }
          note.textContent = refusal(e) + (e.message || e) + (e.data && e.data.hint ? '\n↳ ' + e.data.hint : '');
          if (e.data && ARM_FIX(e.data.refused)) { go.remove(); offerArm(askId, note, btns, close); return; }
          if (m.file && e.data && e.data.refused) { note.textContent = fileWords(e.data.refused); go.remove(); return; } // the same tap would get the same answer
          go.textContent = 'Start with Face ID';
          go.disabled = false;
        }
      });
    }

    // enter: the elevated view (sheet + banner), polling until the runner says it is over.
    function enter(askId, elevation, m) {
      if (last) { drop(last); last = null; }
      const v = { askId, elevation, m, gate: null, top: null, conn: {}, wake: null, streamId: '', streamCtl: null, cur: null, tries: 0, sentFor: '',
        before: new Set(m.steps.map((s) => (s.run && s.run.state === 'done' ? s.run.id : null))) }; // runs of an earlier approval
      live = v;
      v.back = el('div', 'rbback');
      v.sheet = el('div', 'rbsheet rmsheet');
      v.sheet.setAttribute('data-rm', 'elevated');
      v.back.append(v.sheet);
      v.back.addEventListener('click', (e) => { if (e.target === v.back) hide(v); });
      v.head = el('div', 'rmbanner', '');
      v.head.setAttribute('data-rm', 'banner');
      v.gateBox = el('div', 'rmgate');
      v.gateBox.setAttribute('data-rm', 'gate');
      v.askBox = el('div', 'rmask');
      v.askBox.setAttribute('data-rm', 'ask');
      v.outHead = el('div', 'rbnote', '');
      v.out = el('pre', 'rbout');
      v.out.setAttribute('data-rm', 'out');
      v.status = el('div', 'rbstatus', '');
      v.steps = el('div', '');
      const btns = el('div', 'rbbtns');
      v.minBtn = el('button', 'tbtn', 'Hide');
      v.minBtn.addEventListener('click', () => hide(v));
      v.endBtn = el('button', 'tbtn', 'End runner mode');
      v.endBtn.setAttribute('data-rm', 'end');
      v.endBtn.addEventListener('click', () => end(v));
      v.stopBtn = el('button', 'tbtn rmstop', 'Stop');
      v.stopBtn.setAttribute('data-rm', 'stop');
      v.stopBtn.hidden = true;
      v.stopBtn.addEventListener('click', () => stop(v));
      btns.append(v.minBtn, v.endBtn, v.stopBtn);
      // fixed-size sheet (CSS .rmsheet): banner on top, buttons at the bottom, only this area scrolls/changes
      v.detail = el('div', 'rmdetail');
      v.detail.setAttribute('data-rm', 'detail');
      v.detail.append(v.gateBox, v.askBox, v.outHead, v.out, v.status, v.steps);
      v.sheet.append(v.head, v.detail, btns);
      v.pill = el('div', 'rmpill', '');
      v.pill.setAttribute('data-rm', 'pill');
      v.pill.addEventListener('click', () => show(v));
      document.body.append(v.pill);
      v.poller = new Poller({
        elevation,
        gate: () => api('GET', '/api/rc/tower/runner/gate?elevation=' + encodeURIComponent(elevation)),
        verify: () => api('GET', '/api/rc/tower/run/verify?ask=' + encodeURIComponent(askId)),
        onUpdate: (u) => render(v, u),
      });
      v.onVis = () => {
        if (document.visibilityState === 'visible') { if (v.back.isConnected) wakeOn(v); return; }
        const typed = v.row && v.row.input.value;
        wipe(v);
        if (typed) v.row.msg.textContent = 'The row is empty again: the phone was locked, or you were in another app.';
      };
      document.addEventListener('visibilitychange', v.onVis);
      const vv = root.visualViewport;
      if (vv) {
        v.onKeys = () => settleKeys(v);
        v.onPan = () => fitKeys(v);
        vv.addEventListener('resize', v.onKeys);
        vv.addEventListener('scroll', v.onPan);
      }
      show(v);
      render(v, { gate: null, top: null, conn: {} });
      loop(v);
    }

    // Keyboard up: iOS keeps the page as tall as before, so the buttons at the sheet's foot stand behind the keys. The overlay takes
    // the visible area then, measured and corrected as the session sheet does it (app.js applyViewport), and gives it back after.
    function fitKeys(v) {
      const vv = root.visualViewport, V = root.DeckViewport, s = v.back.style;
      if (!vv || !V) return;
      const was = v.back.classList.contains('rmkb');
      // only for the row's own field: under any other one the sheet stays as it was
      const up = !v.over && v.back.isConnected && (was || (!!v.row && document.activeElement === v.row.input)) && V.keyboardUp(vv, root.innerHeight, document.documentElement.clientHeight);
      v.back.classList.toggle('rmkb', up);
      v.back.classList.toggle('rmlow', up && vv.height < 420); // a small phone: the box stops at three lines
      if (!up) { s.top = s.height = s.bottom = ''; return; }
      if (!was) s.top = Math.max(0, vv.offsetTop) + 'px';
      s.height = vv.height + 'px';
      s.bottom = 'auto';
      const top = parseFloat(s.top) || 0;
      s.top = V.sheetTop(top, v.back.getBoundingClientRect().top, V.visibleTop(vv, document.documentElement.getBoundingClientRect().top)) + 'px';
    }
    // iOS moves in steps and does not always say when it is done
    function settleKeys(v) {
      const step = () => {
        fitKeys(v);
        if (v.row && v.back.classList.contains('rmkb') && document.activeElement === v.row.input) reach(v.row);
      };
      step();
      (v.settling || []).forEach(clearTimeout);
      v.settling = [100, 300, 600].map((ms) => setTimeout(step, ms));
    }

    async function loop(v) {
      if (live !== v) return;
      v.looking = true;
      v.turn = (v.turn || 0) + 1;
      const next = await v.poller.tick();
      v.looking = false;
      if (live !== v) return;
      if (next === null) { finish(v, v.poller.reason); return; }
      const soon = v.soon;
      v.soon = false;
      v.timer = setTimeout(() => loop(v), soon ? 0 : next);
    }
    // look(v): now, not at the next turn; never two at a time
    function look(v) {
      if (v.looking) { v.soon = true; return; }
      clearTimeout(v.timer);
      loop(v);
    }

    function show(v) { if (!v.back.isConnected) document.body.append(v.back); v.pill.hidden = true; if (!v.over) wakeOn(v); fitKeys(v); }
    function hide(v) { wipe(v); if (v.over) { drop(v); return; } v.back.remove(); v.pill.hidden = false; wakeOff(v); }
    function drop(v) { // the operator closed an ended view
      v.back.remove();
      v.pill.remove();
      clearTimeout(v.again);
      if (v.streamCtl) v.streamCtl.abort();
      wakeOff(v);
    }

    function render(v, u) {
      if (live !== v) return; // an answer that was on its way when the view ended
      v.gate = u.gate;
      v.conn = u.conn || {};
      if (u.top) {
        v.top = u.top;
        const m2 = sheetModel(u.top, v.askId, { prog: !deps.canProg || deps.canProg() });
        if (m2.ok) { v.m = m2; if (!m2.file) v.steps.replaceChildren(stepList(m2)); }
      }
      bar(v);
      const asks = v.m.file && v.gate && !v.gate.pending ? askView(v.gate.running) : null;
      v.pill.classList.toggle('rmwait', !!((v.gate && v.gate.pending) || (asks && asks.waits && !v.stopping)));
      if (v.conn.over) { finish(v, v.conn.reason); return; }
      drawGate(v);
      if (v.m.file && !v.conn.reconnecting && !v.conn.waiting) drawAsk(v, asks);
      else if (v.stopping && v.row) drawStopping(v);
      const cur = currentRun(v.gate, v.top);
      if (cur && cur.id !== v.streamId) stream(v, cur);
    }

    function bar(v) {
      const line = banner(v.m, v.gate, Object.assign({ stopping: !!v.stopping, looking: !!v.tap }, v.conn));
      v.head.textContent = line;
      v.pill.textContent = '▶ ' + line;
    }

    // --- the script that runs: what it asks, the row, stop ---
    // The row has two fields, and only the one of this question stands there: a box that grows for an answer that shows, one line
    // and an eye for a hidden one. Whether it is hidden is the question's word, never the field's type: the eye changes that.
    const BREAKS = /[\r\n\u2028\u2029]+/;
    const oneLine = (t) => t.split(BREAKS).filter(Boolean).join(' ');
    function wipe(v) {
      const r = v.row;
      if (!r) return;
      eye(r, false);
      r.word.value = r.long.value = '';
      r.lines.hidden = true;
      grow(r);
    }
    function eye(r, on) {
      const i = r.word, type = on ? 'text' : 'password';
      if (i.type !== type) {
        const had = document.activeElement === i, a = i.selectionStart, b = i.selectionEnd;
        i.type = type;
        if (had) i.setSelectionRange(a, b);
      }
      r.eye.setAttribute('aria-pressed', String(on));
      r.eye.setAttribute('aria-label', on ? 'Hide what I typed' : 'Show what I typed');
    }
    function fit(r, hidden) {
      const was = r.input, next = hidden ? r.word : r.long;
      r.eye.hidden = !hidden;
      if (was === next) return;
      const had = document.activeElement === was, text = was.value, at = was.selectionStart, to = was.selectionEnd;
      eye(r, false);
      next.value = hidden ? oneLine(text) : text;
      was.value = '';
      r.slot.insertBefore(next, was); // the new one takes the focus while the old one still stands, or iOS shuts the keyboard
      if (had) next.focus();
      was.remove();
      r.input = next;
      grow(r);
      r.lines.hidden = true;
      // a hidden field holds one line: the lines are put together, and he is told
      if (hidden && BREAKS.test(text)) say(r, 'The lines were put together: a hidden field holds one line. Look with the eye before you send.');
      else count(r);
      if (had) next.setSelectionRange(at, to);
    }
    function say(r, words, join) {
      r.linesText.textContent = words;
      r.join.hidden = !join;
      r.lines.hidden = false;
    }
    // The script reads one line. More of them in the box are said, and nothing is sent until he has decided.
    function count(r) {
      const n = r.input === r.long ? r.long.value.split(/\r\n|[\r\n\u2028\u2029]/).length : 1;
      if (n > 1) say(r, 'This has ' + n + ' lines. The script reads one line, so it is not sent like this.', true);
      else r.lines.hidden = true;
    }
    // about two lines to about five, with the text: the CSS holds both ends
    function grow(r) {
      const t = r.long;
      t.style.height = '';
      if (t.value && t.scrollHeight) t.style.height = t.scrollHeight + 2 + 'px';
    }
    const reach = (r) => r.send.scrollIntoView({ block: 'nearest' });
    // a press that leaves the focus, and so the keyboard, where it is
    const keep = (b) => b.addEventListener('mousedown', (e) => e.preventDefault());

    function drawAsk(v, a) {
      const route = !!(v.gate && v.gate.input_route === true);
      if (a && a.stop && !v.stopping) { // asked in another tab, or before this sheet was opened, or the answer got lost
        v.stopping = { first: a.stop, asked: a.stop, seen: true };
        if (v.row) v.row.msg.textContent = '';
      }
      v.stopBtn.hidden = !(a && route) || (!!v.stopping && !stopLate(v));
      v.endBtn.hidden = !!((a && route) || (v.gate && v.gate.pending));
      if (!a) {
        if (!v.row && !v.askOn) return;
        // it ended, or it is a gate again; or the view is over, and then only what somebody saw may be said
        const half = v.row && v.row.input.value;
        wipe(v);
        const ended = !v.over || v.ended;
        const words = v.unsure ? (ended ? 'The script ended. ' : '') + "I don't know whether your last answer was sent." : !half ? '' : ended ? 'The script ended. Nothing was sent.' : 'What you typed was not sent.';
        v.row = null; v.askOn = false; v.unsure = ''; v.settled = ''; v.stopping = null;
        if (v.onKeys) v.onKeys(); // no field any more, and a removed one says no blur everywhere
        v.askBox.replaceChildren(...(words ? [el('div', 'rbwarn', words)] : []));
        return;
      }
      v.askOn = true;
      if (!route) {
        v.askBox.replaceChildren(el('div', 'rbnote', a.head), el('div', 'rbwarn', 'This server is older than the app: it cannot pass on what you type, and it cannot stop the script.'));
        return;
      }
      if (!v.row) v.row = makeRow(v);
      const r = v.row;
      if (a.over && r.input.value) { wipe(v); r.msg.textContent = 'What you typed was not sent.'; }
      const moved = r.a && r.a.ticket !== a.ticket;
      if (moved) eye(r, false); // shut at the start of every question
      if (r.input.value && moved) {
        r.msg.textContent = 'The question changed. Look before you send.';
        if (r.a.type === 'password' && a.type === 'text') { wipe(v); r.msg.textContent = 'The question changed, and what you type would show. The row is empty again.'; }
      }
      if (v.unsure && a.last && a.last === v.unsure.slice(0, 8)) { v.unsure = ''; v.settled = SENT; v.openTurn = v.turn; }
      if (v.unsure) settleSend(v);
      const shut = !!v.unsure || v.turn < v.openTurn; // an older look still shows the ticket that tower took back
      if (v.settled && !shut) { r.msg.textContent = a.over && v.settled === NOT_SENT ? 'It was not sent.' : v.settled; v.settled = ''; }
      r.a = a;
      fit(r, a.type === 'password');
      r.head.textContent = a.head;
      if (v.stopping) drawStopping(v);
      r.until.textContent = v.stopping ? '' : (v.conn.closed ? 'This ask was closed. The script goes on. ' : '') + a.until;
      r.text.replaceChildren();
      draw(r.text, a.text);
      r.text.hidden = r.says.hidden = !a.text || !!v.stopping;
      const folded = a.fold && !r.opened && !r.input.value, none = !!v.stopping || a.over;
      if (folded || none) eye(r, false);
      r.openBtn.hidden = !folded || none;
      r.box.hidden = folded || none;
      r.signed.hidden = folded || none;
      r.shut.hidden = !a.over || !!v.stopping;
      r.send.disabled = r.empty.disabled = !a.open || !!r.busy || shut;
      r.wait.textContent = a.open || r.busy || shut ? '' : 'The row opens again when the script says something new.';
    }

    // What stands there while he asked to stop: "Stopping…" only as long as that can be true, then what he can do.
    const stopLate = (v) => Date.now() - v.stopping.asked >= STOP_WAIT_MS;
    function drawStopping(v) {
      const when = 'You asked to stop at ' + clock(v.stopping.first / 1000);
      v.row.head.textContent = v.conn.reconnecting ? when + '. No contact now, so I don\'t know whether it ended. The app keeps trying.'
        : stopLate(v) ? when + ', and it has not ended yet. ' + (v.stopping.again ? 'Ask' : 'Tap Stop again. If that does not help, ask') + ' tower to look on ' + v.m.file.host + '.'
          : v.stopping.again ? 'Asked again. The first Stop came at ' + clock(v.stopping.first / 1000) + '; the script gets no new time.'
            : v.stopping.seen ? 'Stopping. The Stop came at ' + clock(v.stopping.first / 1000) + '; the script has 10 seconds from then.'
              : 'Stopping… it has 10 seconds to clean up.';
    }

    // A Send without an answer. A look that shows the old ticket proves nothing: the Send may still be on its way. So the phone takes
    // the ticket back, and tower says whether it was used; after "no" it can never be used any more. Asked again at each look.
    async function settleSend(v) {
      if (v.asking) return;
      const ticket = v.unsure, r = v.row;
      v.asking = true;
      let res = null;
      try { res = await api('POST', '/api/rc/tower/runner/input', { elevation: v.elevation, run: v.unsureRun, ticket, void: true }); } catch (_) { /* still not known */ }
      v.asking = false;
      if (live !== v || v.row !== r || v.unsure !== ticket) return;
      if (!res || typeof res.used !== 'boolean') {
        if (++v.askedVoid >= 3) r.msg.textContent = "I don't know whether it was sent, and tower gives no answer. The row stays shut until it does. Look at the output; Stop still works.";
        return;
      }
      v.unsure = '';
      v.settled = !res.used ? NOT_SENT : res.part ? FILE_WORDS['input-unsure'] : SENT;
      v.openTurn = v.turn + 1;
      look(v);
    }

    function makeRow(v) {
      const r = { a: null, busy: false, opened: false };
      const tag = (n, k) => { n.setAttribute('data-rm', k); return n; };
      r.head = tag(el('div', 'rbtitle', ''), 'ask-head');
      r.until = el('div', 'rbnote', '');
      r.says = tag(el('div', 'rbnote', 'the script says:'), 'ask-says'); // its own words: it can imitate any other line of this sheet
      r.text = tag(el('pre', 'rbline', ''), 'ask-text');
      r.signed = tag(el('div', 'rbnote', ''), 'ask-signed');
      draw(r.signed, 'asks you: ' + v.m.file.asks);
      const field = (name) => {
        const i = tag(document.createElement(name), 'ask-input');
        i.className = 'rmword';
        i.autocomplete = 'off';
        i.setAttribute('autocorrect', 'off');
        i.setAttribute('autocapitalize', 'off');
        i.spellcheck = false;
        i.setAttribute('writingsuggestions', 'false');
        i.setAttribute('aria-label', 'Answer to the script');
        i.addEventListener('focus', () => settleKeys(v)); // the keys may be up already, or on their way
        i.addEventListener('blur', () => settleKeys(v)); // on their way out, and iOS may not say when they are gone
        return i;
      };
      r.word = field('input');
      r.word.type = 'password';
      r.word.addEventListener('input', () => { if (!r.word.value) r.lines.hidden = true; });
      r.word.addEventListener('paste', (e) => { // a break at the end is dropped by the field, and so not sent
        const t = e.clipboardData ? e.clipboardData.getData('text') : '';
        if (BREAKS.test(t.replace(/[\r\n\u2028\u2029]+$/, ''))) say(r, 'What you pasted had more than one line, and a hidden field holds one. Look with the eye before you send.');
      });
      r.long = field('textarea');
      r.long.rows = 2;
      r.long.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) e.preventDefault(); });
      r.long.addEventListener('beforeinput', (e) => { if (e.inputType === 'insertLineBreak' || e.inputType === 'insertParagraph') e.preventDefault(); });
      r.long.addEventListener('input', () => {
        const was = r.long.style.height, said = r.lines.hidden;
        grow(r);
        count(r);
        if (r.long.style.height !== was || r.lines.hidden !== said) reach(r); // Send moved: keep it in sight
      });
      r.input = r.word;
      r.eye = tag(el('button', 'rbeye', ''), 'ask-eye');
      r.eye.type = 'button';
      keep(r.eye);
      r.eye.addEventListener('click', () => eye(r, r.word.type === 'password'));
      r.linesText = el('span', '', '');
      r.join = tag(el('button', 'tbtn', 'Join into one line'), 'ask-join');
      keep(r.join);
      r.join.addEventListener('click', () => {
        r.long.value = oneLine(r.long.value);
        r.msg.textContent = '';
        grow(r);
        count(r);
      });
      r.lines = tag(el('div', 'rbwarn rblines', ''), 'ask-lines');
      r.lines.setAttribute('role', 'status');
      r.lines.append(r.linesText, r.join);
      r.lines.hidden = true;
      eye(r, false);
      r.send = tag(el('button', 'tbtn tprimary', 'Send'), 'ask-send');
      r.empty = tag(el('button', 'tbtn', 'Send empty'), 'ask-empty');
      r.send.addEventListener('click', () => sendRow(v, false));
      r.empty.addEventListener('click', () => sendRow(v, true));
      r.wait = el('div', 'rbnote', '');
      r.shut = el('div', 'rbnote', 'You cannot answer it any more. Stop still works.');
      r.msg = tag(el('div', 'rbnote', ''), 'ask-msg');
      r.msg.setAttribute('role', 'status');
      const btns = el('div', 'rbbtns');
      btns.append(r.empty, r.send);
      r.box = el('div', '');
      r.slot = el('div', 'rbfield');
      r.slot.append(r.input, r.eye);
      r.box.append(r.slot, r.lines, tag(el('div', 'rbnote', 'We hide it in our log. The script can keep it, and a session on ' + v.m.file.host + ' that cheats can read it.'), 'ask-under'), btns, r.wait);
      r.openBtn = tag(el('button', 'tbtn', 'Type something'), 'ask-open');
      r.openBtn.addEventListener('click', () => { r.opened = true; drawAsk(v, r.a); });
      const more = el('div', 'rbbtns');
      more.append(r.openBtn);
      v.askBox.replaceChildren(r.head, r.until, r.says, r.text, r.signed, more, r.box, r.shut, r.msg);
      return r;
    }

    // One line, once. It leaves the row before the request leaves the phone, and nothing here sends it again.
    async function sendRow(v, empty) {
      const r = v.row;
      if (!r || !r.a || r.busy || !r.a.open || v.stopping || v.unsure || v.turn < v.openTurn) return;
      const a = r.a;
      let text = r.input.value;
      if (empty && text) { r.msg.textContent = 'The row is not empty. Nothing was sent.'; return; }
      if (!empty && !text) { r.msg.textContent = 'The row is empty. To send only Enter, use "Send empty".'; return; }
      if (r.input === r.long && BREAKS.test(text)) { count(r); r.msg.textContent = 'Not sent: the script reads one line. Join the lines, or change the text.'; return; }
      const body = { elevation: v.elevation, run: a.run, ticket: a.ticket, text };
      wipe(v);
      text = '';
      r.busy = true;
      r.send.disabled = r.empty.disabled = true;
      r.msg.textContent = 'Sending…';
      try {
        const sent = api('POST', '/api/rc/tower/runner/input', body);
        body.text = '';
        await sent;
        r.msg.textContent = SENT;
      } catch (e) {
        const code = e.data && e.data.refused;
        if (code) r.msg.textContent = code === 'ended' ? 'The approval was ended. Nothing was sent.' : fileWords(code);
        else { v.unsure = a.ticket; v.unsureRun = a.run; v.askedVoid = 0; r.msg.textContent = "I don't know whether it was sent. Looking…"; }
      }
      r.busy = false;
      if (v.row === r && live === v) look(v);
    }

    async function stop(v) {
      const a = v.row && v.row.a, was = v.stopping; // a later stop does nothing new at tower: the 10 seconds go from the first
      if (!a || !confirm(was ? 'Ask again? The first Stop came at ' + clock(was.first / 1000) + '; the script gets no new time.' : 'Stop the script? It gets 10 seconds to clean up. It may be half done.')) return;
      wipe(v);
      v.stopBtn.disabled = true;
      try {
        const res = await api('POST', '/api/rc/tower/runner/stop', { elevation: v.elevation, run: a.run });
        const first = Number.isFinite(res && res.first) ? res.first * 1000 : was ? was.first : 0;
        v.stopping = { first: first || Date.now(), asked: Date.now(), again: !!first };
        if (v.row) v.row.msg.textContent = '';
      } catch (e) {
        if (v.row) v.row.msg.textContent = e.data && e.data.refused === 'input-ended' ? 'The script had already ended.' : e.data && e.data.refused ? fileWords(e.data.refused) : 'Not confirmed: tap Stop again.';
      }
      v.stopBtn.disabled = false;
      if (live === v) look(v);
    }

    function drawGate(v) {
      const before = v.gate && v.gate.attempt > 1 && v.top && Array.isArray(v.top.items) ? v.top.items.find((it) => it.index === v.gate.step) : null;
      const g = gateView(v.gate, before && before.run);
      const key = g ? [v.gate.nonce, g.kind, g.step].join(':') : v.conn.waiting ? 'wait' : 'none';
      if (key === v.gateKey) { settleTap(v); return; } // keep a half-typed word across polls
      v.gateKey = key;
      if (v.tap) { v.tap = null; bar(v); }
      v.gateBox.replaceChildren();
      if (!g) {
        if (v.conn.waiting) v.gateBox.append(el('div', 'rbnote', 'approved: tower is getting ready…'));
        if (v.conn.reconnecting) v.gateBox.append(el('div', 'rbnote', 'reconnecting to deck-remote… the runner keeps waiting at its gate'));
        return;
      }
      const file = v.m.file;
      v.gateBox.append(el('div', 'rbtitle', (file ? '' : 'Step ' + (g.step + 1) + ': ') + (g.title || '(untitled)')));
      const meta = el('div', 'rbnote', file ? (g.attempt > 1 ? 'attempt ' + g.attempt : 'Ready. Nothing runs yet.') : 'class ' + g.class + (g.attempt > 1 ? ' · attempt ' + g.attempt : ''));
      v.gateBox.append(meta);
      if (g.note) v.gateBox.append(el('div', g.word ? 'rbwarn' : 'rbnote', g.note));
      const ended = before ? (file ? fileEnd(before.run, v.m.file.host) : R.limitWords(before.run)) : '';
      if (ended) v.gateBox.append(el('div', 'rbwarn', ended));
      if (g.body !== null) {
        const pre = el('pre', file ? 'rbline' : 'rbline rmcode');
        pre.setAttribute('data-rm', 'body');
        pre.textContent = g.body; // already escaped by tower; never HTML
        v.gateBox.append(el('div', 'rbnote', (file ? 'the exact command' : 'the exact step') + (g.sha8 ? ' · sha256 ' + g.sha8 : '')), pre);
      } else v.gateBox.append(el('div', 'rbwarn', 'the runner sent no step text: check it on the laptop before you run it'));
      let input = null;
      if (g.word) {
        input = document.createElement('input');
        input.type = 'text';
        input.maxLength = 64;
        input.autocomplete = 'off';
        input.setAttribute('autocapitalize', 'off');
        input.spellcheck = false;
        input.placeholder = 'retype the word' + (g.wordLen ? ' (' + g.wordLen + ' characters)' : '');
        input.className = 'rmword';
        input.setAttribute('data-rm', 'word');
        v.gateBox.append(input);
      }
      const row = el('div', 'rbbtns');
      const msg = el('div', 'rbnote', '');
      let maybe = false; // a Run of this question got no clear answer: it can still arrive before a Quit
      g.buttons.forEach((b) => {
        const btn = el('button', 'tbtn' + (b.primary ? ' tprimary' : ''), file && b.decision === 'quit' ? (g.attempt > 1 ? 'Close' : 'Not now') : b.label);
        btn.setAttribute('data-rm', 'decide-' + b.decision);
        btn.addEventListener('click', async () => {
          if (b.decision === 'quit' && !confirm(!v.m.file ? 'Quit this runner here? The steps left stay open for the laptop.' : g.kind === 'look-first' ? 'Close this? Nothing runs.' : maybe ? 'Quit? The Run you tapped before may still arrive, and then the file starts. If not, a later start needs Face ID again.' : 'Quit? The file does not start' + (g.attempt > 1 ? ' again' : '') + '; a later start needs Face ID again.')) return;
          let body;
          try { body = decisionBody(v.elevation, v.gate, b.decision, input && input.value); } catch (e) { msg.textContent = e.message; return; }
          row.querySelectorAll('button').forEach((x) => { x.disabled = true; });
          msg.textContent = 'sending: ' + b.label.toLowerCase();
          try {
            await api('POST', '/api/rc/tower/runner/gate', body);
            if (input) input.value = '';
            msg.textContent = '✓ ' + b.label.toLowerCase() + ' sent';
          } catch (e) {
            if (e.unsure || e.status === 429) { // 429: this server still has the first tap, or just passed it on
              const start = b.decision === 'run' || b.decision === 'retry';
              const what = start ? "I don't know whether it started" : "I don't know whether that arrived";
              if (file) meta.textContent = ''; // "Nothing runs yet" is not known any more
              msg.textContent = what + '. Looking…';
              maybe = maybe || start;
              if (key === v.gateKey) v.tap = { what, start, from: v.turn + 1, tries: 0, msg, row }; // else the next question stands there already
              if (live === v) { bar(v); look(v); }
              return;
            }
            msg.textContent = refusal(e) + (e.message || e) + (e.data && e.data.hint ? '\n↳ ' + e.data.hint : '');
            if (v.m.file && e.data && e.data.refused) msg.textContent = fileWords(e.data.refused);
            row.querySelectorAll('button').forEach((x) => { x.disabled = false; });
          }
        });
        row.append(btn);
      });
      v.gateBox.append(row, msg);
    }

    // A tap on the gate without an answer. Only a look that began after it counts. The same question there: tower still waits, and says no more than
    // that, because the tap can still be on its way. A second one is safe: a question is answered once.
    function settleTap(v) {
      const t = v.tap;
      if (!t) return;
      if (v.conn.reconnecting) {
        if (++t.tries >= 3) t.msg.textContent = t.what + ', and tower gives no answer. The buttons stay shut until it does.';
        return;
      }
      if (v.turn < t.from) return;
      v.tap = null;
      bar(v);
      t.msg.textContent = 'Tower still waits for your tap here. You can tap again' + (t.start ? ': it cannot start twice.' : '.');
      t.row.querySelectorAll('button').forEach((x) => { x.disabled = false; });
    }

    // stream: the step's output through GET run/stream. A dropped stream is not a result: the
    // next poll that still names this run id reopens it (from the top, the output is redrawn).
    async function stream(v, cur) {
      if (v.streamCtl) v.streamCtl.abort();
      const ctl = new AbortController();
      v.streamCtl = ctl;
      if (!v.cur || v.cur.id !== cur.id) v.tries = 0;
      v.cur = cur;
      v.streamId = cur.id;
      v.out.textContent = '';
      v.outHead.textContent = 'step ' + (cur.step + 1) + ' output · ' + cur.id;
      v.done = false;
      v.ran = null;
      v.status.textContent = v.lost ? UNKNOWN_END : '⏳ running…';
      v.status.className = 'rbstatus';
      const q = '?ask=' + encodeURIComponent(v.askId) + '&item=' + cur.step + '&id=' + encodeURIComponent(cur.id);
      let buf = '';
      let done = false;
      try {
        const res = await fetch('/api/rc/tower/run/stream' + q, { headers: deps.authHeaders(), signal: ctl.signal });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const rd = res.body.getReader();
        const dec = new TextDecoder();
        for (;;) {
          const { value, done: eof } = await rd.read();
          if (eof) break;
          const p = R.parseSSE(buf + dec.decode(value, { stream: true }));
          buf = p.rest;
          for (const ev of p.events) {
            if (ev.event === 'line') v.out.textContent += ev.data + '\n';
            else if (ev.event === 'capped') v.out.textContent += '[this view shows at most 64 kB of output]\n'; // the server's note names a button of another sheet
            else if (ev.event === 'done') {
              done = v.done = true;
              v.ran = ev.data;
              const rs = R.runState(ev.data);
              v.status.textContent = (v.m.file && fileEnd(ev.data, v.m.file.host)) || (rs ? rs.glyph + ' ' + rs.text : 'finished');
              v.status.className = 'rbstatus trb-' + (rs ? rs.tone : 'dim');
            }
          }
          v.out.scrollTop = v.out.scrollHeight;
        }
      } catch (e) {
        if (e.name === 'AbortError') return;
      }
      if (!done && v.streamCtl === ctl) {
        if (!v.over) {
          v.status.textContent = 'output stream lost: reconnecting (the step goes on)';
          v.streamId = ''; // the next poll naming this run reopens it
        } else if (v.tries < 5) { // no poll any more
          v.tries++;
          v.status.textContent = 'the output was interrupted: trying again…';
          v.again = setTimeout(() => stream(v, cur), 2000 * v.tries);
        } else v.status.textContent = 'the output did not arrive completely';
      }
    }

    async function end(v) {
      if (!confirm(v.m.file ? 'End this approval? ' + goesOn(v.m) + ' A new start needs Face ID again.' : 'End runner mode? ' + goesOn(v.m) + ' The tmux window stays; the laptop can resume.')) return;
      const label = v.endBtn.textContent;
      v.endBtn.disabled = true;
      v.endBtn.textContent = 'Ending…';
      try {
        await api('POST', '/api/rc/tower/runner/end', { elevation: v.elevation });
        finish(v, 'ended (operator)');
      } catch (e) {
        v.endBtn.disabled = false;
        v.endBtn.textContent = label;
        toast('End runner mode', refusal(e) + (e.message || e));
      }
    }

    // finish: the view stays, with the output, until the operator closes it. Hidden: a toast, and after a good run the
    // pill stays too, so that the output can still be opened.
    function finish(v, reason) {
      if (live !== v) return;
      live = null;
      v.over = true;
      clearTimeout(v.timer);
      document.removeEventListener('visibilitychange', v.onVis);
      if (v.onKeys) {
        root.visualViewport.removeEventListener('resize', v.onKeys);
        root.visualViewport.removeEventListener('scroll', v.onPan);
        (v.settling || []).forEach(clearTimeout);
        fitKeys(v); // v.over: the overlay is the whole page again
      }
      wakeOff(v);
      v.lost = lost(v.m, reason);
      v.ended = !v.lost && (ranOut(v.ran) || ((v.top && v.top.items) || []).some((it) => it.run && (v.cur ? it.run.id === v.cur.id : !v.before.has(it.run.id)) && ranOut(it.run)));
      const ended = endView(v.m, reason, v.top, v.ended);
      if (v.lost && !v.done && v.cur) v.status.textContent = UNKNOWN_END;
      if (v.m.file && ended.word === 'done') ended.text = fileEnd(v.top.items[0].run, v.m.file.host) || ended.text;
      if (v.m.file) drawAsk(v, null);
      v.stopBtn.hidden = true;
      const good = ended.word === 'done';
      // The output goes on to its end, also when the approval is over. The last run of this approval may have come and gone between two polls.
      const at = ((v.top && v.top.items) || []).filter((it) => it.run && (it.run.state === 'done' || it.run.state === 'running') && typeof it.run.id === 'string' && !v.before.has(it.run.id)).pop();
      const cur = at ? { step: at.index, id: at.run.id } : v.cur;
      if (cur && cur.id !== v.streamId) stream(v, cur);
      const line = banner(v.m, null, { over: true, word: ended.word });
      v.head.textContent = line;
      v.pill.textContent = (good ? '✓ ' : '') + line;
      v.pill.classList.remove('rmwait');
      v.gateBox.replaceChildren(el('div', 'rbnote', ended.text));
      v.endBtn.hidden = true;
      v.minBtn.textContent = 'Close';
      if (v.back.isConnected || !good) v.pill.remove(); else last = v;
      if (!v.back.isConnected) toast('Runner mode', ended.text);
      if (deps.loadTower) deps.loadTower();
    }

    return { open, active: () => (live ? { askId: live.askId, elevation: live.elevation } : null) };
  }

  const api = { FILE_WORDS, END_WORDS, hiddenParts, fileWords, sourceKind, fileModel, askView, fileEnd, ARM_FIX, cleanComplete, endView, START_WAIT_MS, sheetModel, gateView, decisionBody, currentRun, banner, backoff, Poller, mount, POLL_MS, POLL_MAX_MS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.DeckRunner = api;
})(typeof window !== 'undefined' ? window : globalThis);
