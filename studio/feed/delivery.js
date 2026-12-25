// The same-origin outbox bridges the brief gap between a visible card or a
// dislike click and the server acknowledgement. No cookie or login is stored.
// A copy sent by another tab or a reloaded page is safe to replay.
const prefix = 'cinatra:feed:pending:';
const ageLimit = 120000;
const requestId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)),
  x => x.toString(16).padStart(2, '0')).join('');

export function createDelivery(api, profile) {
  const writes = new Set();
  let leaving = false;
  window.addEventListener('pagehide', () => { leaving = true; });
  window.addEventListener('pageshow', () => { leaving = false; });

  function discard(key) {
    try { localStorage.removeItem(key); } catch { /* Storage may be disabled. */ }
  }
  async function transmit(key, item) {
    const shown = item.kind === 'shown' || item.kind === 'cinema-shown' || item.kind === 'cinema-visible';
    const path = item.kind === 'cinema-visible' ? '/api/feed/cinema/visible' :
      item.kind === 'cinema-shown' ? '/api/feed/cinema/shown' :
      item.kind === 'cinema-hide' ? '/api/feed/cinema/hide' : shown ? '/api/feed/shown' : '/api/events';
    // A retry must not be able to target arbitrary endpoints or event types.
    const body = shown ? {display: item.display} : item.kind === 'cinema-hide'
      ? {id: item.movie, requestId: item.requestId} : {jobId: item.jobId, clipId: item.clipId,
      type: 'dislike', display: item.display, requestId: item.requestId};
    try {
      await api(path, {method: 'POST', keepalive: true, signal: AbortSignal.timeout(5000),
        headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)}, item.profile);
      discard(key);
      return true;
    } catch (error) {
      if (['404', '409', '410'].includes(error.message)) {
        discard(key);
        return false;
      }
      if (!shown && !leaving) discard(key); // The active UI rolls back the click.
      throw error;
    }
  }

  function submit(item) {
    // Two events for the same display can be in flight at the same time.
    const key = prefix + (item.kind === 'cinema-visible' ? 'visible:' : '') + (item.requestId || item.display);
    item.profile = profile();
    item.at = Date.now();
    try {
      if (item.profile) localStorage.setItem(key, JSON.stringify(item));
    } catch { /* HttpOnly-cookie flow still works with keepalive. */ }
    const task = transmit(key, item).finally(() => writes.delete(task));
    writes.add(task);
    return task;
  }

  async function flush() {
    await Promise.allSettled([...writes]);
    let keys;
    try { keys = Object.keys(localStorage).filter(k => k.startsWith(prefix)); }
    catch { return; }
    for (const key of keys) {
      let item;
      try { item = JSON.parse(localStorage.getItem(key)); } catch { discard(key); continue; }
      if (!item || !/^[a-f0-9]{24}$/.test(item.profile) || !Number.isFinite(item.at) ||
          item.at < Date.now() - ageLimit || item.at > Date.now() + ageLimit ||
          !['shown', 'dislike', 'cinema-hide', 'cinema-shown', 'cinema-visible'].includes(item.kind)) {
        discard(key);
        continue;
      }
      // Missing grants after an expiry or restart are terminal, not a reason
      // to issue a new impression or carry a hide into a different profile.
      await transmit(key, item);
    }
  }

  return {
    visibleMovie: display => submit({kind:'cinema-visible', display}).catch(() => false),
    showMovie: display => submit({kind:'cinema-shown', display}).catch(() => false),
    hideMovie: movie => submit({kind:'cinema-hide', movie, requestId:requestId()}),
    show: display => submit({kind: 'shown', display}).catch(() => false),
    hide: ({jobId, id, display}) => submit({kind: 'dislike', requestId: requestId(), jobId, clipId: id, display}),
    flush
  };
}
