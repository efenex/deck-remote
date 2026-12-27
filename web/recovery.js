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
  //   ALONE_MS     nothing at all came since then. The first questions include small ones that also a full
  //                host answers in milliseconds: there is no connection.
  //   LOST_MS      the last request could not be made, and nothing came for so long: three tries.
  const QUIET_MS = 60000, LIST_RED_MS = 300000, SETTLE_MS = 5000, ALONE_MS = 15000, LOST_MS = 30000;
  // Without a connection the page cannot see why. Only "this phone has no network" is something that the
  // phone itself knows (c.noNetwork). So the most likely reason is a question, not a claim.
  const lastOf = (c, list, now) => { const at = c.lastContact || list.at; return at ? ' Last contact: ' + clock(at, now) : ''; };
  function noConnection(c, list, name, now, more) {
    return (c.noNetwork ? 'This phone has no network.' : 'No connection to ' + name + '. Is Tailscale on?' + (more || '')) + lastOf(c, list, now);
  }
  // Something answered in its place (a 502 of tailscale serve): the way there works, the app on it does not.
  const HEARD_MS = 30000;
  const onlyProxy = (c, now) => now - (c.proxyAt || 0) <= HEARD_MS && (c.proxyAt || 0) > c.lastContact;
  const proxyText = (c, list, name, now) => name + ' can be reached, but deck-remote does not run on it.' + lastOf(c, list, now);
  function hostState(c, list, host, now = Date.now()) {
    const name = host || 'the server', from = c.watchFrom || 0, watched = now - from;
    const quiet = now - Math.max(c.lastContact || 0, from), age = now - list.at;
    const old = list.at ? 'list ' + ageText(age) + ' old' : 'no list yet';
    if (list.denied) return { kind: 'bad', text: list.error };
    const alone = quiet >= watched; // nothing since he looks
    if (quiet > (c.noNetwork ? SETTLE_MS : alone ? ALONE_MS : c.offline ? LOST_MS : QUIET_MS)) {
      if (onlyProxy(c, now)) return { kind: 'bad', text: proxyText(c, list, name, now) };
      return { kind: 'bad', text: noConnection(c, list, name, now, ' If it is, ' + name + ' does not answer.'), away: true };
    }
    if ((!list.at || age > LIST_RED_MS) && watched > LIST_RED_MS) {
      return { kind: 'bad', text: name + ' answers, but its list does not get newer · ' + old + (list.error ? ' · ' + list.error : '') };
    }
    if ((!list.at || age >= STALE_AFTER_MS) && watched >= SETTLE_MS) return { kind: 'slow', text: alone ? 'Connecting to ' + name + ' · ' + old : name + ' is slow, ' + old };
    return { kind: 'live', text: 'Live' };
  }
  // A tapped session that this phone does not know, and the question for it (GET /api/rc/status) failed.
  // "Gone" only when the host said that. again: worth another try by itself.
  function seekState(e, c, list, host, now = Date.now()) {
    const name = host || 'the server';
    if (e.status === 404 && e.data && e.data.gone === true) return { gone: true, title: 'This session is gone', text: name + ' does not have it any more.' };
    if (e.status === 401) return { title: 'This phone is not paired', text: e.message };
    const then = ' The session opens here by itself as soon as ';
    if (onlyProxy(c, now)) return { again: true, title: proxyText(c, list, name, now), text: then.trim() + ' it runs.' };
    if (!e.status && (c.noNetwork || now - c.lastContact > HEARD_MS)) {
      return { again: true, away: true, title: noConnection(c, list, name, now),
        text: (c.noNetwork ? '' : 'If Tailscale is on, then ' + name + ' does not answer.') + then + 'there is a connection.' };
    }
    return { again: true, title: name + ' does not answer yet', text: 'There is a connection, but ' + name + ' could not look up this session.' + then + 'it can.' };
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

  const api = { listFeedback, listResponse, hostState, seekState, updateWorker };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.DeckRecovery = api;
})(typeof window !== 'undefined' ? window : globalThis);
