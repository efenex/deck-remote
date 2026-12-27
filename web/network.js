// Bounded requests include body consumption: a server can stall after headers.
(function (root) {
  'use strict';
  async function request(fetcher, url, options, read, timeout = 12000) {
    const controller = new AbortController();
    let timer;
    try {
      return await Promise.race([
        Promise.resolve().then(() => fetcher(url, Object.assign({}, options, { signal: controller.signal }))).then(read),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error('Host did not respond within ' + timeout / 1000 + ' s'));
            controller.abort();
          }, timeout);
        }),
      ]);
    } finally { clearTimeout(timer); }
  }
  // An answer walk presses one key per question and checks the live menu after each; on a loaded
  // host that is seconds per question, not a 12 s request. The budget grows with the question count.
  function answerBudget(questions) {
    return Math.min(120000, 20000 + 15000 * Math.max(1, questions | 0));
  }
  // May a failed request have done its work all the same? Yes when no answer came, when the answer is
  // not the server's own (a proxy's 502/504), or when the server says so itself (`unknown`). Every
  // other error of the server means that nothing was started or sent. A read, or the request for a
  // Face ID challenge, does nothing.
  function unsure(method, path, status, data) {
    if (method === 'GET' || /\/challenge(\?|$)/.test(path)) return false;
    if (!status) return true;
    if (data && data.unknown === true) return true;
    return status >= 500 && !(data && typeof data.error === 'string');
  }
  function retryDelay(failures) { return Math.min(30000, 1000 * Math.pow(2, Math.min(failures, 5))); }
  // A moment for a person: local time, with the date when it was another day.
  function clock(ms, now = Date.now()) {
    const d = new Date(ms), two = (n) => String(n).padStart(2, '0');
    const at = two(d.getHours()) + ':' + two(d.getMinutes());
    return d.toDateString() === new Date(now).toDateString() ? at
      : d.getDate() + ' ' + ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getMonth()] + ' ' + at;
  }
  // The terminal page.
  function feedback(s, now = Date.now()) {
    return 'Host unreachable · attempt ' + s.attempt +
      (s.nextRetry ? ' · next retry in ' + Math.max(0, Math.ceil((s.nextRetry - now) / 1000)) + ' s' : ' · connecting…') +
      ' · last error: ' + (s.error || 'connection lost') + ' · last contact: ' + (s.lastContact ? clock(s.lastContact, now) : 'never') +
      ' · cached data may be stale' + (s.failures >= 3 ? ' · Host may be asleep.' : '');
  }
  const api = { request, unsure, answerBudget, retryDelay, feedback, clock };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.DeckNetwork = api;
})(typeof window !== 'undefined' ? window : globalThis);
