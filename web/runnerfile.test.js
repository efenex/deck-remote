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
    source: { kind: 'file', v: 1, host: 'testbox', path: '/home/op/runs/hello.py', sha256: SUM, interpreter: 'python3', args: [],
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
    path: '/home/op/runs/hello.py', sha256: SUM, missing: [], refused: '',
    files: [{ name: 'hello.py', sha256: 'a'.repeat(64), size: '40 bytes' }, { name: 'helper.py', sha256: 'c'.repeat(64), size: '2.0 KB (2048 bytes)' }],
  });
});

const MISSING = {
  command: (r) => { delete r.line; }, machine: (r) => { r.source.host = ''; }, goal: (r) => { delete r.source.about.goal; }, 'how long': (r) => { r.source.about.eta = null; },
  'what it asks': (r) => { r.source.about.asks = ' '; }, 'who read it': (r) => { r.source.about.reader = 7; }, "reader's report": (r) => { r.source.about.report = { path: '/r/hello.md' }; },
  'the way back': (r) => { delete r.source.about.undo; }, 'second run': (r) => { r.source.rerun = 'toString'; }, 'Face ID or Vault': (r) => { r.mode = 'off'; },
  checksum: (r) => { r.source.sha256 = 'abc'; }, interpreter: (r) => { r.source.interpreter = ''; }, arguments: (r) => { delete r.source.args; },
  files: (r) => { r.source.files[1].size = 0; }, path: (r) => { r.source.path = '/home/op/runs/other.py'; },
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
    [(r) => { delete r.look_first; }, /Look first/],
    [(r) => { r.mode = 'vault'; }, /contradicts itself/],
    [(r) => { r.needs_arm = true; }, /contradicts itself/],
    [(r) => { delete r.policy; }, /Tower refused this \(runner-files-policy\)/],
    [(r) => { r.policy = { ok: false, code: 'constructor' }; }, /Tower refused this \(constructor\)/],
    [(r) => { delete r.kind; }, /does not know this kind/],
    [(r) => { r.source.kind = 'tree'; }, /does not know this kind/],
    [(r) => { r.source.v = 2; }, /does not know this kind/],
    [(r) => { delete r.source.kind; }, /does not know this kind/],
    [(r, t) => { t.seq.sig = 'expired'; }, /signature is not valid \(expired\)/],
    [(r, t) => { t.seq.state = 'complete'; }, /already run to the end/],
    [(r, t) => { t.seq.complete = true; }, /already run to the end/],
  ];
  for (const [patch, want] of cases) {
    const m = model(patch);
    assert.strictEqual(m.startable, false, String(want));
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
