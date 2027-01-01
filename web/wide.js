/* deck-remote on a tablet: when the panes stand side by side, and what a key does there.
 *
 * The rules for the looks are the two blocks at the end of the style sheet in index.html; their
 * conditions are TABLET and MEDIA. A phone fits neither, also on its side (at most 956x440).
 * A key only moves the marker, opens what is marked, closes, or goes to the text field. There is no
 * key that answers, approves, sends or starts anything.
 *
 * Loaded before app.js; the same file is required by node --test (wide.test.js).
 */
(function (root) {
  'use strict';

  const MEDIA = '(min-width:900px) and (min-height:600px)';                // panes side by side, and keys
  const TABLET = '(min-width:768px) and (min-height:900px),' + MEDIA;      // readable lines, room for a finger

  const KEYS = { ArrowDown: 'down', ArrowUp: 'up', ArrowLeft: 'left', ArrowRight: 'right', Enter: 'open', Escape: 'close', r: 'write' };

  // action(event, c) -> down|up|left|right|open|close|write|blur, or '' for a key that is not ours.
  // c: { typing: a field has the focus, onControl: a button or link has it, busy: something lies over
  // the page that takes the keys itself (a question, a run, a document) }
  function action(e, c) {
    if (c.busy || e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return '';
    const a = Object.prototype.hasOwnProperty.call(KEYS, e.key) ? KEYS[e.key] : '';
    if (c.typing) return a === 'close' ? 'blur' : '';
    if (a === 'open' && c.onControl) return ''; // the browser presses that button
    if (e.repeat && (a === 'open' || a === 'write' || a === 'close')) return '';
    return a;
  }

  // The next id from `at`; the first one when nothing is marked. It does not go round.
  function step(ids, at, dir) {
    const i = ids.indexOf(at);
    if (i < 0) return ids[0] || '';
    return ids[Math.min(ids.length - 1, Math.max(0, i + dir))];
  }

  const api = { MEDIA, TABLET, action, step };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.DeckWide = api;
})(typeof window !== 'undefined' ? window : globalThis);
