// Run: node --test web/
// What became of a typed answer to tower (towerdraft.js createSends): the rules without a page.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const D = require('./towerdraft.js');

function storage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => { m.set(k, '{}'); } };
}
let n = 0;
const make = (st) => D.createSends(st, { newId: () => 'c' + (++n), now: () => 1000 });

test('a verdict that comes before the response counts', () => {
  const s = make(storage());
  const c = s.begin('a', 'yes');
  s.verdict('a', 'r1', 'sent', '');
  s.accepted('a', c, { requestId: 'r1' });
  assert.equal(s.takeDelivered('a'), 'yes');
  assert.equal(s.takeDelivered('a'), null, 'only once: the same words typed later stay');
});

test('no answer: it may have been sent, and the repeat carries the same id', () => {
  const s = make(storage());
  const c = s.begin('a', 'yes');
  s.refused('a', c, false, 'timeout');
  assert.match(s.view('a').text, /may have been sent/);
  assert.equal(s.busy('a', 'yes'), false);
  assert.equal(s.begin('a', 'yes'), c);
  s.refused('a', c, false, 'timeout');
  assert.notEqual(s.begin('a', 'no'), c, 'another text is another answer');
});

test('no connection: it says so, and one tap sends the same answer; not after a real no', () => {
  const s = make(storage());
  const c = s.begin('a', 'yes');
  s.again('a', c);
  assert.equal(s.view('a').text, 'No connection, sending again: “yes”');
  assert.equal(s.busy('a', 'yes'), true);
  s.refused('a', c, false, 'Load failed');
  assert.match(s.view('a').text, /^Not confirmed: Load failed\..*never sent twice/);
  assert.equal(s.view('a').resend, 'yes');
  assert.equal(s.begin('a', 'yes'), c);
  s.refused('a', c, true, 'needs Face ID');
  assert.equal(s.view('a').resend, '');
});

test('after a reload the phone still knows its own answer and clears the draft on delivery only', () => {
  const st = storage();
  const c = make(st).begin('a', 'yes'); // the app dies before any response
  const s = make(st);
  assert.match(s.view('a').text, /may have been sent/);
  s.sync([{ id: 'r1', client: c, ask: 'a', text: 'yes', state: 'waiting', at: 5 }]);
  assert.match(s.view('a').text, /^Waiting for tower/);
  assert.equal(s.busy('a', 'yes'), true);
  assert.equal(s.takeDelivered('a'), null);
  s.sync([{ id: 'r1', client: c, ask: 'a', text: 'yes', state: 'sent', at: 5 }]);
  assert.equal(s.takeDelivered('a'), 'yes');
});

test('an answer from another phone is shown but never clears a draft here', () => {
  const s = make(storage());
  s.sync([{ id: 'r9', client: 'zz', ask: 'a', text: 'yes', state: 'sent', at: 5 }]);
  assert.match(s.view('a').text, /^Delivered/);
  assert.equal(s.takeDelivered('a'), null);
  s.sync([{ id: 'r9', client: 'zz', ask: 'a', text: 'yes', state: 'failed', error: 'busy', at: 5 }]);
  assert.equal(s.view('a').restore, 'yes');
});

test('an older read does not undo a verdict; a refusal is a refusal', () => {
  const s = make(storage());
  const c = s.begin('a', 'yes');
  s.accepted('a', c, { requestId: 'r1' });
  s.verdict('a', 'r1', 'failed', 'target busy');
  s.sync([{ id: 'r1', client: c, ask: 'a', text: 'yes', state: 'waiting', at: 5 }]);
  assert.match(s.view('a').text, /^Not delivered \(target busy\)/);
  const d = s.begin('a', 'yes');
  assert.notEqual(d, c);
  s.refused('a', d, true, 'read-only token');
  assert.match(s.view('a').text, /^Not delivered \(read-only token\)/);
});

test('a waiting answer says from when and what for, never "send it again"', () => {
  const s = make(storage()), at = Date.now();
  const c = s.begin('a', 'yes');
  s.accepted('a', c, { requestId: 'r1' });
  assert.equal(s.view('a').text, 'Waiting for tower: “yes”');
  s.waiting('a', 'r1', at, 'tower is busy');
  const v = s.view('a');
  assert.match(v.text, /^Waiting for tower since \d\d:\d\d, tower is busy: “yes”$/);
  assert.ok(!v.resend && !v.restore && s.busy('a', 'yes'));
  s.sync([{ id: 'r1', client: c, ask: 'a', text: 'yes', state: 'waiting', at, why: 'tower is not running' }]);
  assert.match(s.view('a').text, /tower is not running/);
  s.sync([{ id: 'r1', client: c, ask: 'a', state: 'sent', at }]); // the server no longer has the text
  assert.equal(s.takeDelivered('a'), 'yes');
  assert.equal(s.view('a').text, 'Delivered to tower: “yes”');
});
