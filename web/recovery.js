// Pure list freshness and bounded service-worker update helpers.
(function (root) {
  'use strict';
  const clock = (typeof module !== 'undefined' && module.exports ? require('./network.js') : root.DeckNetwork).clock;
  function ageText(ms) {
    const seconds = Math.max(0, Math.floor(ms / 1000));
    return seconds < 60 ? seconds + ' s' : seconds < 3600 ? Math.floor(seconds / 60) + ' min' :
      seconds < 86400 ? Math.floor(seconds / 3600) + ' h' : Math.floor(seconds / 86400) + ' d';
  }
  // For Settings, Resync: he asked for it, so he gets the whole story.
  function listFeedback(s, now = Date.now()) {
    const label = s.at ? 'List from ' + ageText(now - s.at) + ' ago' : 'List age unknown (no successful refresh)';
    return label + (s.cached ? ' · cached' : '') +
      (s.error ? ' · refresh failed: ' + s.error : s.loading ? ' · refreshing…' : '') +
      (s.serverStale ? ' · server refresh pending or failed; retrying' : '');
  }

  const STALE_AFTER_MS = 45000;
  // The line above the list. Red means: something is wrong. One slow or missed answer is not.
  //   QUIET_MS     nothing at all came: the list is asked for every 20 s and waits 12 s, so in 60 s
  //                three questions in a row stayed without an answer.
  //   LIST_RED_MS  the host answers, but its list does not get newer: a build may take a minute, so in
  //                5 minutes several failed.
  //   SETTLE_MS    after opening or coming back the first answer gets this long before a word appears.
  // Both count from the last time that the app was opened or came back (c.watchFrom): a phone that lay
  // in a pocket for an hour has not been waiting for an hour.
  const QUIET_MS = 60000, LIST_RED_MS = 300000, SETTLE_MS = 5000;
  function hostState(c, list, host, now = Date.now()) {
    const name = host || 'the server', from = c.watchFrom || 0, watched = now - from;
    const quiet = now - Math.max(c.lastContact || 0, from), age = now - list.at;
    const old = list.at ? 'list ' + ageText(age) + ' old' : 'no list yet';
    if (list.denied) return { kind: 'bad', text: list.error };
    if (quiet > QUIET_MS) {
      return { kind: 'bad', text: name + (c.lastContact ? ' has not answered since ' + clock(c.lastContact, now) : ' does not answer') + ', trying again · ' + old };
    }
    if ((!list.at || age > LIST_RED_MS) && watched > LIST_RED_MS) {
      return { kind: 'bad', text: name + ' answers, but its list does not get newer · ' + old + (list.error ? ' · ' + list.error : '') };
    }
    if ((!list.at || age >= STALE_AFTER_MS) && watched >= SETTLE_MS) return { kind: 'slow', text: name + ' is slow, ' + old };
    return { kind: 'live', text: 'Live' };
  }

  function listResponse(headers, now = Date.now()) {
    const rawAge = headers && headers.get('X-Sessions-Age-Ms');
    const age = rawAge == null || rawAge === '' ? NaN : Number(rawAge);
    const validAge = Number.isFinite(age) && age >= 0;
    const kind = headers && headers.get('X-Sessions-Cache');
    // sessions.go serves stale-while-revalidate: with a 4 s fresh window, a 1.2 s grace
    // and builds of 2-5 s on a busy host, EVERY 20 s poll can legitimately answer with
    // the previous rebuild (kind=stale, age ~20 s). That is a healthy server, not a
    // failure, so only call the list server-stale once it is older than two poll
    // intervals plus a build. A failed rebuild of an expired cache (kind=miss, old
    // body) has a large age and lands here too. Without an age, trust kind=stale.
    const stale = validAge ? age >= STALE_AFTER_MS : kind === 'stale';
    return { at: stale && !validAge ? 0 : Math.max(0, now - (validAge ? age : 0)),
      cached: stale, serverStale: stale };
  }

  // update() resolves once the update check finishes, not once installation/activation does.
  // Keep Resync bounded if an update is stalled; do not reload into the old controller.
  async function updateWorker(reg, timeout = 12000) {
    if (!reg) return false;
    const before = reg.active;
    let timer, finished = false;
    let cleanup = () => {};
    try {
      return await Promise.race([
        (async () => {
          await reg.update();
          if (finished) return false;
          const worker = reg.installing || reg.waiting;
          if (worker) await new Promise((resolve, reject) => {
            const changed = () => {
              if (worker.state === 'activated') resolve();
              else if (worker.state === 'redundant') reject(new Error('App update installation failed'));
            };
            cleanup = () => worker.removeEventListener('statechange', changed);
            worker.addEventListener('statechange', changed);
            changed();
          });
          return !!before && reg.active !== before;
        })(),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('App update check timed out')), timeout); }),
      ]);
    } finally { finished = true; clearTimeout(timer); cleanup(); }
  }

  const api = { listFeedback, listResponse, hostState, updateWorker };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.DeckRecovery = api;
})(typeof window !== 'undefined' ? window : globalThis);
