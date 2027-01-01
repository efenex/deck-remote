'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const G = require('./askgo.js');

class Node {
  constructor(tag) { this.tag = tag; this.children = []; this.on = {}; this.own = ''; }
  append(...n) { this.children.push(...n); }
  setAttribute() {}
  addEventListener(k, f) { this.on[k] = f; }
  set textContent(t) { this.own = String(t); }
  get textContent() { return this.own + this.children.map((c) => c.textContent).join(''); }
  all(cls) { return (this.className || '').split(' ').includes(cls) ? [this] : this.children.flatMap((c) => c.all(cls)); }
}
const doc = { createElement: (t) => new Node(t) };
const links = [{ title: 'bb-a', word: 'go a', label: 'one', url: 'https://x/#bb-a/go%20a' }, { title: 'bb-b', word: 'go b', url: 'https://x/#bb-b/go%20b' }];

test('how a session stands, in words', () => {
  const at = Date.parse('2027-01-01T10:00:00Z'), h = 3600e3;
  assert.match(G.said({ state: 'ready', since: '2027-01-01T10:00:00Z' }, at + 5 * 60e3), /^Ready since [\d:]+( [AP]M)?\.$/);
  assert.match(G.said({ state: 'ready', since: '2027-01-01T10:00:00Z' }, at + 5 * h), /5 hours ago\.$/);
  assert.match(G.said({ state: 'ready', since: '2027-01-01T10:00:00Z' }, at + 72 * h), /3 days ago\.$/);
  assert.equal(G.said({ state: 'ready' }, at), 'Ready.');
  assert.match(G.said({ state: 'asleep' }, at), /sleeps or has no network/);
  assert.equal(G.said({ state: 'x' }, at), 'I cannot tell how the session stands.');
});

test('a link per word, and only a link; a dead card takes no tap', async () => {
  const calls = [];
  let live = false;
  const o = { live: () => live, now: () => 0, api: async (...a) => { calls.push(a.slice(0, 2)); return { go: [{ state: 'busy' }] }; } };
  const box = G.box(doc, 'a b', links, o);
  assert.deepEqual(box.all('go-link').map((a) => [a.textContent, a.href, a.rel]), [['go a ›', links[0].url, 'noopener noreferrer'], ['go b ›', links[1].url, 'noopener noreferrer']]);
  let stopped = 0;
  const e = { stopPropagation() {}, preventDefault() { stopped++; } };
  box.all('go-link')[0].on.click(e); live = true; box.all('go-link')[0].on.click(e);
  assert.equal(stopped, 1);
  for (let i = 0; i < 5; i++) await null;
  assert.deepEqual(box.all('go-state').map((n) => n.textContent), ['Busy now.', 'I cannot tell how the session stands.']);
  assert.deepEqual(calls, [['GET', '/api/rc/tower/go?ask=a%20b']]);
  const lost = G.box(doc, 'a', links, { ...o, api: async () => { throw new Error('x'); } });
  for (let i = 0; i < 5; i++) await null;
  assert.equal(lost.all('go-state')[0].textContent, 'I cannot tell how the session stands.');
  assert.equal(G.box(doc, 'a', [], o), null);
});
