// Ephemeral native live-registry evidence. This is not task coverage or history.
export function nativeActivityStatus(row) {
  if (!row) return null;
  if (row.turns > 0) return { tone: 'working', label: 'Working' };
  const count = row.subagents + row.background;
  return count > 0 ? { tone: 'working', label: `Background work · ${count} active` } : null;
}

export function mergeNativeActivity(current, native) {
  if (!native) return current;
  // Attention and failures stay on top; a live local turn beats a roster
  // count. A bare turn-complete/neutral label may NOT mask fresh roster
  // evidence — delegated work outlives the turn that dispatched it.
  if (current?.tone === 'attention' || current?.tone === 'failure') return current;
  if (current?.tone === 'working' && (current.label || '').startsWith('Working')) return current;
  return native;
}

export function createNativeActivityController({ runtime, publish, binding = () => null, pollMs = 10000, ttlMs = 30000, timeoutMs = 5000, visible = () => true }) {
  let alive = true, open = false, epoch = 0, pending = false, timer = null, expiry = null, abort = null;
  let rows = {}, revisions = {};
  const emit = () => publish({ ...rows });
  const clear = () => { rows = {}; clearTimeout(expiry); expiry = null; emit(); };
  const schedule = () => {
    clearTimeout(timer);
    if (alive && open && visible()) timer = setTimeout(refresh, pollMs);
  };
  async function refresh() {
    if (!alive || !open || !visible() || pending) return;
    pending = true;
    const generation = epoch, captured = { ...revisions };
    let deadline;
    const requestAbort = new AbortController();
    abort = requestAbort;
    try {
      const result = await Promise.race([
        runtime.activity.roster({ signal: requestAbort.signal, timeoutMs }),
        new Promise((_, reject) => { deadline = setTimeout(() => { requestAbort.abort(); reject(new Error('timeout')); }, timeoutMs); }),
      ]);
      if (!alive || !open || generation !== epoch) return;
      if (!Array.isArray(result?.sessions)) throw new Error('invalid roster');
      const next = {};
      for (const row of result.sessions) {
        const id = row?.session_id;
        if (typeof id !== 'string' || !id || (revisions[id] || 0) !== (captured[id] || 0)) continue;
        const turns = row.turns ?? 0;
        if (![turns, row.subagents, row.background].every((n) => Number.isSafeInteger(n) && n >= 0)) continue;
        if (turns || row.subagents || row.background) next[id] = { turns, subagents: row.subagents, background: row.background };
      }
      // An event after request start owns its session until a later poll.
      for (const id of Object.keys(rows)) if ((revisions[id] || 0) !== (captured[id] || 0)) next[id] = rows[id];
      rows = next; emit();
      clearTimeout(expiry);
      expiry = setTimeout(clear, ttlMs);
    } catch (error) {
      if (alive && open && generation === epoch && (error?.code === -32601 || error?.error?.code === -32601)) clear();
    } finally {
      clearTimeout(deadline);
      if (generation === epoch) { abort = null; pending = false; schedule(); }
    }
  }
  function connection(state) {
    epoch += 1; abort?.abort(); abort = null; pending = false; open = state === 'open';
    clearTimeout(timer); clear();
    if (open) refresh();
  }
  function event(event) {
    if (!open || !['message.start', 'message.complete', 'error', 'session.info'].includes(event?.type)) return;
    const liveId = event.session_id;
    if (typeof liveId !== 'string' || !liveId) return;
    const current = binding() || {};
    const aliased = current.aliases && typeof current.aliases === 'object' ? current.aliases[liveId] : null;
    const stored = aliased || (current.liveSessionId === liveId ? current.storedSessionId : null);
    const ids = stored && stored !== liveId ? [stored, liveId] : [liveId];
    let changed = false;
    const next = { ...rows };
    for (const id of ids) {
      revisions[id] = (revisions[id] || 0) + 1;
      if (next[id]) { delete next[id]; changed = true; }
    }
    if (changed) { rows = next; emit(); }
  }
  return { refresh, connection, event, dispose() { alive = false; epoch += 1; abort?.abort(); clearTimeout(timer); clearTimeout(expiry); } };
}
