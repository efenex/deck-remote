'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const between = (a, b) => source.slice(source.indexOf(a), source.indexOf(b, source.indexOf(a)));

// The real renderer with a stub page: which buttons and which words the card gets.
function card(info) {
  const make = (tag, cls, text) => ({ tag, cls, textContent: text || '', dataset: {}, children: [], addEventListener() {}, appendChild(c) { this.children.push(c); } });
  const mount = make('div'), parts = {};
  const ctx = {
    $: (sel) => (sel === '#approveMount' ? mount : (parts[sel] ||= make('div'))),
    el: make, esc: (s) => s, wireHoldAction() {}, syncComposerLock() {}, terminalAnswerLink: () => make('a', 'menu-terminal', 'Answer in terminal'),
  };
  vm.runInNewContext(between('  function permissionSummary(', '  // Claude blocks an unattended') + between('  function renderApprovePanel(', '  function terminalAnswerLink(') + '\nthis.render = renderApprovePanel;', ctx);
  ctx.render({ id: 's1' }, info);
  const all = (n) => [n, ...n.children.flatMap(all)];
  return { html: mount.children[0].innerHTML, text: parts['#permText'].textContent, buttons: all(parts['#approvalActions']).filter((n) => n.tag === 'button').map((n) => n.textContent), links: all(parts['#approvalActions']).filter((n) => n.tag === 'a').length };
}

test('a request that is only partly visible says so and has no approve button', () => {
  const reason = 'Only part of this request is visible: open the terminal';
  const c = card({ id: 'a', text: 'rm x', readOnly: true, readOnlyReason: reason });
  assert.ok(c.html.includes(reason));
  assert.ok(!c.html.includes('re-checked before any key'));
  assert.deepEqual(c.buttons, []);
  assert.equal(c.links, 1);
});

test('a whole request keeps its button and all of its text', () => {
  const text = 'Bash command\n' + Array.from({ length: 400 }, (_, i) => 'row ' + i).join('\n');
  const c = card({ id: 'a', text, actions: ['approve-once'] });
  assert.equal(c.text, text);
  assert.deepEqual(c.buttons, ['Hold to approve']);
  assert.ok(!c.html.includes('Only part'));
});
