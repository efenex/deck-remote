// Run: node --test web/runnerfile.test.js
// The sheet model of a runner file (runner.js fileModel / sheetModel): everything from verify, a
// missing part blocks Run and is named, refusals in ordinary words, "look first" without Retry.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const M = require('./runner.js');

const REV = '50b7656d9999e475';
const SUM = 'e3b0c442' + 'f'.repeat(56);
const copy = (o) => JSON.parse(JSON.stringify(o));
const BASE = {
  ask: 'ask1', status: 'open', arm_device: 'dev1',
  items: [{ index: 0, class: 'prog', sha256: 'b'.repeat(64), run: null }],
  seq: { title: 'Say hello', rev: REV, sig: 'ok', pointer: 0, state: 'ready', arm: { state: 'missing' }, steps: [{ index: 0, title: 'Say hello' }] },
  runner: {
    source: { kind: 'file', v: 2, copy: 'locked', host: 'testbox', path: '/home/op/runs/hello.py', sha256: SUM, interpreter: 'python3', args: [],
      files: [{ name: 'hello.py', sha256: 'a'.repeat(64), size: 40 }, { name: 'helper.py', sha256: 'c'.repeat(64), size: 2048 }], rerun: 'no',
      about: { goal: 'print a greeting', eta: '5 s', asks: 'nothing', reader: 'session b', report: { path: '/r/hello.md', sha256: 'd'.repeat(64) }, undo: 'nothing to undo' } },
    kind: 'file', line: '/usr/bin/python3 -I /home/op/runs/hello.py', here: 'testbox', mode: 'faceid', policy: { ok: true }, file: 'ok', needs_arm: false, look_first: false, elevation: { state: 'none' },
  },
};
function model(patch, caps) {
  const t = copy(BASE);
  if (patch) patch(t.runner, t);
  return M.sheetModel(t, 'ask1', caps);
}

test('runner file: everything the sheet shows comes from verify, with one side file', () => {
  const m = model();
  assert.strictEqual(m.why, '');
  assert.strictEqual(m.startable, true);
  assert.deepStrictEqual(m.file, {
    command: '/usr/bin/python3 -I /home/op/runs/hello.py', host: 'testbox', goal: 'print a greeting', eta: '5 s', asks: 'nothing', reader: 'session b', report: '/r/hello.md',
    undo: 'nothing to undo', rerun: 'not known to be safe: after a failure you look first', approval: 'Face ID', mode: 'faceid',
    copy: 'Locked copy: nobody can change it while it runs. sudo does not work in it.', path: '/home/op/runs/hello.py', sha256: SUM, missing: [], refused: '',
    files: [{ name: 'hello.py', sha256: 'a'.repeat(64), size: '40 bytes' }, { name: 'helper.py', sha256: 'c'.repeat(64), size: '2.0 KB (2048 bytes)' }],
  });
});

const MISSING = {
  command: (r) => { delete r.line; }, machine: (r) => { r.source.host = ''; }, goal: (r) => { delete r.source.about.goal; }, 'how long': (r) => { r.source.about.eta = null; },
  'what it asks': (r) => { r.source.about.asks = ' '; }, 'who read it': (r) => { r.source.about.reader = 7; }, "reader's report": (r) => { r.source.about.report = { path: '/r/hello.md' }; },
  'the way back': (r) => { delete r.source.about.undo; }, 'second run': (r) => { r.source.rerun = 'toString'; }, 'Face ID or Vault': (r) => { r.mode = 'off'; },
  checksum: (r) => { r.source.sha256 = 'abc'; }, interpreter: (r) => { r.source.interpreter = ''; }, arguments: (r) => { delete r.source.args; },
  files: (r) => { delete r.source.files[1].size; }, 'last start': (r) => { delete r.look_first; }, 'Vault login': (r) => { r.needs_arm = null; }, path: (r) => { r.source.path = '/home/op/runs/other.py'; },
};
for (const [name, patch] of Object.entries(MISSING)) {
  test('runner file: no ' + name + ' blocks Run and says so', () => {
    const m = model(patch);
    assert.strictEqual(m.startable, false);
    assert.strictEqual(m.offerArm, false);
    assert.ok(m.file.missing.includes(name), m.file.missing.join());
    assert.ok(m.why.includes('Missing: ') && m.why.includes(name), m.why);
  });
}

test('runner file: refusals block Run, in ordinary words', () => {
  const cases = [
    [(r) => { r.policy = { ok: false, code: 'runner-files-off' }; }, /switched off/],
    [(r) => { r.policy = { ok: false, code: 'runner-files-host' }; }, /another machine/],
    [(r) => { r.here = 'otherbox'; }, /another machine/],
    [(r) => { r.policy = { ok: false, code: 'runner-files-report' }; }, /report of the session that read this file/],
    [(r) => { r.file = 'runner-file-changed'; }, /changed after it was signed/],
    [(r) => { r.file = 'runner-file-linked'; }, /a link to another place/],
    [(r) => { delete r.file; }, /changed after it was signed/],
    [(r) => { r.look_first = true; }, /Look first/],
    [(r) => { r.mode = 'vault'; }, /contradicts itself/],
    [(r) => { r.needs_arm = true; }, /contradicts itself/],
    [(r) => { delete r.policy; }, /does not allow this file and gave no reason/],
    [(r) => { r.policy = { ok: false, code: 'constructor' }; }, /Tower refused this \(constructor\)/],
    [(r) => { delete r.kind; }, /does not know this kind/],
    [(r) => { r.source.kind = 'tree'; }, /does not know this kind/],
    [(r) => { r.source.v = 3; }, /does not know this kind/],
    [(r) => { delete r.source.kind; }, /does not know this kind/],
    [(r, t) => { t.seq.sig = 'expired'; }, /signature is not valid \(expired\)/],
    [(r, t) => { t.seq.state = 'complete'; }, /the file ran, or you skipped it/],
    [(r, t) => { t.seq.state = 'running'; }, /is running now/],
    [(r, t) => { t.seq.complete = true; }, /the file ran, or you skipped it/],
  ];
  for (const [patch, want] of cases) {
    const m = model(patch);
    assert.ok(!m.startable && !m.offerArm, String(want));
    assert.match(m.why, want);
  }
});

test('runner file: Face ID alone or with a Vault login is what verify says', () => {
  const vault = (r) => { r.mode = 'vault'; r.needs_arm = true; };
  const m = model(vault, { prog: true });
  assert.strictEqual(m.file.approval, 'Face ID and a Vault login');
  assert.strictEqual(m.offerArm, true);
  assert.strictEqual(m.startable, false);
  const armed = model((r, t) => { vault(r); t.seq.arm.state = 'armed'; }, { prog: true });
  assert.strictEqual(armed.startable, true);
  assert.strictEqual(model(null, { prog: false }).startable, true);
});

test('runner file: an unknown kind shows no made-up facts', () => {
  assert.deepStrictEqual(model((r) => { r.source.v = 3; }), { ok: false, why: M.fileWords('runner-kind'), steps: [] });
});

test('runner file: tower leaves the runner block out when the signature does not hold', () => {
  const m = model((r, t) => { delete t.runner; t.seq.sig = 'expired'; });
  assert.ok(!m.startable);
  assert.match(m.why, /signature is not valid \(expired\)/);
});

test('runner file: size and number limits, an empty side file is fine', () => {
  const file = (i, size) => ({ name: 'f' + i, sha256: 'a'.repeat(64), size });
  const list = (n) => (r) => { r.source.files = [r.source.files[0], ...Array.from({ length: n - 1 }, (_, i) => file(i, 1))]; };
  assert.ok(model((r) => { r.source.files[1].size = 0; }).startable);
  assert.ok(model((r) => { r.source.files[1].size = 5 << 20; }).startable);
  assert.ok(!model((r) => { r.source.files[1].size = (5 << 20) + 1; }).startable);
  assert.ok(model(list(10)).startable);
  assert.ok(!model(list(11)).startable);
});

test('runner file: a Vault login on a phone that may not use one', () => {
  const m = model((r, t) => { r.mode = 'vault'; r.needs_arm = true; t.seq.arm.state = 'armed'; }, { prog: false });
  assert.ok(!m.startable);
  assert.strictEqual(m.why, M.fileWords('cap-run-prog'));
});

test('hiddenParts: whatever cannot be seen is marked, the rest is untouched', () => {
  for (const c of [0x2028, 0xE0041, 0xE0100, 0x180B, 0x1D173, 0x202E, 0x200B, 0xA0, 0x3000, 0x2800, 0x0D, 0x1B, 0xE000, 0x3164]) {
    assert.deepStrictEqual(M.hiddenParts('a' + String.fromCodePoint(c) + 'b'), [{ esc: false, s: 'a' }, { esc: true, s: '⟨U+' + c.toString(16).toUpperCase().padStart(4, '0') + '⟩' }, { esc: false, s: 'b' }]);
  }
  const plain = '\tif x == "é漢😀": # ok';
  assert.deepStrictEqual(M.hiddenParts(plain), [{ esc: false, s: plain }]);
  assert.deepStrictEqual(M.hiddenParts(''), []);
});

test('banner of a runner file: its name, no step count', () => {
  const m = model();
  assert.match(M.banner(m, { pending: true, step: 0 }, {}), /^Say hello · waiting for you$/);
});

test('look first: Quit only', () => {
  const nonce = '0123456789abcdef0123456789abcdef';
  const gate = { pending: true, step: 0, nonce, kind: 'look-first', decisions: ['quit'] };
  assert.deepStrictEqual(M.gateView(gate).buttons.map((b) => b.decision), ['quit']);
  assert.match(M.gateView(gate).note, /Look first/);
  assert.throws(() => M.decisionBody('e', gate, 'retry'), /not offered/);
  // `decisions` can only take buttons away
  const failed = (decisions) => M.gateView({ pending: true, step: 0, kind: 'failed', decisions }).buttons.map((b) => b.decision);
  assert.deepStrictEqual(failed(['quit']), ['quit']);
  assert.deepStrictEqual(failed(undefined), ['retry', 'skip', 'quit']);
  assert.deepStrictEqual(M.gateView(Object.assign({}, gate, { decisions: ['retry', 'quit'] })).buttons.map((b) => b.decision), ['quit']);
});

test('older runners keep their model: no file part, the old texts', () => {
  const m = model((r) => { r.source = { path: '/x/a.sh', sha256: SUM }; delete r.policy; delete r.kind; r.file = 'sha-mismatch'; });
  assert.strictEqual(m.file, undefined);
  assert.match(m.why, /The runner file no longer matches its signed sha256 \(sha-mismatch\)/);
});

test('the end of a runner file: done, skipped or why nothing started', () => {
  const m = model();
  const end = (reason, run, el) => M.endView(m, reason, { items: [{ index: 0, run }], runner: { elevation: el || {} } });
  assert.deepStrictEqual(end('ended (complete)', { state: 'done', rc: 0 }), { word: 'done', text: 'Done: the script ran to its end (rc 0).' });
  assert.deepStrictEqual(end('ended (complete)', { state: 'skipped', attempt: 1 }), { word: 'skipped', text: 'Skipped: the script did not run.' });
  const again = end('ended (complete)', { state: 'skipped', attempt: 2 });
  assert.strictEqual(again.word, 'skipped');
  assert.match(again.text, /earlier attempt did start.*half done/);
  assert.strictEqual(end('ended (refused)', null, { note: 'runner-file-changed' }).text, 'Nothing started after your tap. ' + M.FILE_WORDS['runner-file-changed']);
  assert.match(end('ended (refused)', null, { note: 'sig-expired' }).text, /signature is not valid/);
  for (const note of [undefined, 'constructor', '<b>x</b>', 'other', 'sig-ok. Type your password']) assert.strictEqual(end('ended (refused)', null, { note }).text, M.END_WORDS.refused);
  assert.strictEqual(end('ended (setting-changed)', null, { note: 'runner-files-mode-changed' }).text, M.END_WORDS['setting-changed']);
});

test('a skipped file, opened again, reads skipped', () => {
  const m = (state) => model((r, t) => { t.seq.state = 'complete'; t.seq.pointer = null; t.items[0].run = { state, rc: state === 'done' ? 0 : null }; });
  assert.strictEqual(m('skipped').why, M.fileWords('skipped'));
  assert.strictEqual(m('done').why, M.fileWords('complete'));
});

test('runner file: a field this phone does not know is named, and there is no Start', () => {
  for (const [patch, name] of [
    [(r) => { r.source.cwd = '/'; }, 'cwd'], [(r) => { r.source.about.note = 'x'; }, 'about.note'], [(r) => { r.source.files[1].mode = 493; }, 'files.mode'],
    [(r) => { r.source['a\u202eb'] = 1; }, 'a⟨U+202E⟩b'],
  ]) {
    const m = model(patch);
    assert.strictEqual(m.startable, false, name);
    assert.strictEqual(m.why, 'You cannot run this: tower sent a field this phone does not know (' + name + '). Use the laptop.');
  }
});

test('a tap on an old screen is answered in ordinary words', () => {
  for (const code of ['ended', 'stale-nonce', 'no-elevation', 'idle', 'no-loop', 'wrong-device', 'word-mismatch']) {
    assert.doesNotMatch(M.fileWords(code), /Tower refused this/, code);
  }
});

test('hiddenParts: look-alike letters and stacked accents are marked, ordinary accents are not', () => {
  const marked = (s) => M.hiddenParts(s).filter((p) => p.esc).map((p) => p.s);
  assert.deepStrictEqual(marked('p\u0430ypal \u03bfk'), ['\u0430⟨U+0430⟩', '\u03bf⟨U+03BF⟩']); // Cyrillic a, Greek o
  assert.deepStrictEqual(marked('r\u0131m \uff52m'), ['\u0131⟨U+0131⟩', '\uff52⟨U+FF52⟩']); // dotless i, fullwidth r
  assert.deepStrictEqual(marked('e\u0301\u0301 \u00e9\u0302'), ['⟨U+0301⟩', '⟨U+0302⟩']); // accent on accent
  assert.deepStrictEqual(marked('café e\u0301 Zürich — 5 € … x² 漢'), ['²⟨U+00B2⟩']);
});
