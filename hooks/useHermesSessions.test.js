import { test } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { useHermesSessions } from './useHermesSessions.js';

// Same hook dispatcher approach as useHermesConnection.test.js, with memoized callbacks.
function harness(props) {
  const internals = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const slots = []; let index = 0, effects = [], value, mounted = true, scheduled = false;
  const changed = (old, deps) => !old || deps.some((v, n) => v !== old.deps[n]);
  const dispatcher = {
    useRef(initial) { const i = index++; return slots[i] ||= { current: initial }; },
    useState(initial) {
      const i = index++; if (!(i in slots)) slots[i] = initial;
      return [slots[i], (v) => {
        const next = typeof v === 'function' ? v(slots[i]) : v;
        if (Object.is(next, slots[i])) return;
        slots[i] = next;
        if (!scheduled) { scheduled = true; queueMicrotask(() => { scheduled = false; if (mounted) HookRender(); }); }
      }];
    },
    useCallback(fn, deps) { const i = index++; if (changed(slots[i], deps)) slots[i] = { deps, fn }; return slots[i].fn; },
    useEffect(fn, deps) { const i = index++; const old = slots[i]; if (changed(old, deps)) effects.push(() => { old?.cleanup?.(); slots[i] = { deps, cleanup: fn() }; }); },
  };
  function HookRender(next = props) {
    props = next; index = 0; effects = [];
    const previous = internals.H; internals.H = dispatcher;
    try { value = useHermesSessions(props); } finally { internals.H = previous; }
    effects.forEach((f) => f()); return value;
  }
  return { render: HookRender, get value() { return value; }, unmount() { mounted = false; slots.forEach((s) => s?.cleanup?.()); } };
}
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
function fixture() {
  const requests = [];
  const runtime = { connectionState: 'open', sessions: {
    list() { const d = deferred(); requests.push({ type: 'list', ...d }); return d.promise; },
    search(query) { const d = deferred(); requests.push({ type: 'search', query, ...d }); return d.promise; },
  } };
  const store = { async getRecord() { return null; }, async getMeta() { return null; }, async putMeta() {}, async putRecord() {}, async touchRecord() {} };
  const props = { runtime, profile: 'one', cacheStore: () => store, getActiveSessionIds: () => [] };
  const oldFetch = globalThis.fetch; globalThis.fetch = async () => ({ ok: true, json: async () => ({ pins: [] }) });
  const h = harness(props); h.render();
  return { h, props, store, requests, close() { h.unmount(); globalThis.fetch = oldFetch; } };
}

test('late recent response cannot replace an explicitly submitted search', async () => {
  const f = fixture();
  try {
    f.h.value.refreshSessions(); await flush();
    f.h.value.refreshSessions('  needle  '); await flush();
    assert.equal(f.requests[1].query, 'needle');
    f.requests[1].resolve({ results: [{ id: 'match' }] }); await flush();
    f.requests[0].resolve({ sessions: [{ id: 'recent' }] }); await flush();
    assert.deepEqual(f.h.value.sessions, [{ id: 'match' }]);
    assert.equal(f.h.value.searching, true);
  } finally { f.close(); }
});

test('initial roster starts before open and shares the open refresh without reading cache early', async () => {
  const f = fixture(); let reads = 0;
  f.props.runtime.connectionState = 'connecting';
  f.store.getRecord = async () => { reads++; return null; };
  try {
    const initial = f.h.value.startInitialList(); await flush();
    assert.equal(f.requests.length, 1);
    assert.equal(reads, 0);
    f.props.runtime.connectionState = 'open';
    const refresh = f.h.value.refreshSessions(); await flush();
    assert.equal(f.requests.length, 1);
    f.requests[0].resolve({ sessions: [{ id: 'live' }] });
    await Promise.all([initial, refresh]); await flush();
    assert.deepEqual(f.h.value.sessions, [{ id: 'live' }]);
  } finally { f.close(); }
});

test('draft is not submitted by refresh and stale errors cannot end latest loading', async () => {
  const f = fixture();
  try {
    f.h.value.setQuery('draft'); await flush();
    f.h.value.refreshSessions(); await flush();
    assert.equal(f.requests[0].type, 'list');
    f.h.value.refreshSessions('first'); await flush();
    f.h.value.refreshSessions('second'); await flush();
    f.requests[1].reject(Error('old failure')); await flush();
    assert.equal(f.h.value.sessionsError, null); assert.equal(f.h.value.sessionsLoading, true);
    f.requests[2].resolve({ results: [{ id: 'second' }] }); await flush();
    f.h.value.setQuery('unsubmitted'); await flush();
    f.h.value.refreshSessions(); await flush();
    assert.equal(f.requests[3].query, 'second');
    f.requests[3].resolve({ results: [{ id: 'second-again' }] }); await flush();
    assert.deepEqual(f.h.value.sessions, [{ id: 'second-again' }]);
  } finally { f.close(); }
});

test('clear wins over old search and profile swap ignores old responses', async () => {
  const f = fixture();
  try {
    f.h.value.refreshSessions('old'); await flush();
    f.h.value.refreshSessions(''); await flush();
    f.requests[1].resolve({ sessions: [{ id: 'recent' }] }); await flush();
    f.requests[0].resolve({ results: [{ id: 'old' }] }); await flush();
    assert.deepEqual(f.h.value.sessions, [{ id: 'recent' }]); assert.equal(f.h.value.searching, false);
    f.h.value.refreshSessions('owned'); await flush();
    f.h.value.setQuery('profile draft'); await flush();
    const nextCalls = []; const nextRuntime = { sessions: { search(q) { nextCalls.push(q); return Promise.resolve({ results: [{ id: 'new-profile' }] }); } } };
    f.h.render({ ...f.props, runtime: nextRuntime, profile: 'two' }); await flush();
    f.h.value.refreshSessions(); await flush();
    assert.deepEqual(nextCalls, ['profile draft']);
    f.requests[2].resolve({ results: [{ id: 'wrong-profile' }] }); await flush();
    assert.deepEqual(f.h.value.sessions, [{ id: 'new-profile' }]);
  } finally { f.close(); }
});

test('stale cached recent read cannot overwrite search or issue list request', async () => {
  const f = fixture(); const cached = deferred();
  f.store.getRecord = () => cached.promise;
  try {
    f.h.value.refreshSessions(); await flush();
    f.h.value.refreshSessions('query'); await flush();
    f.requests[0].resolve({ results: [{ id: 'match' }] }); await flush();
    cached.resolve({ data: { sessions: [{ id: 'cached' }] } }); await flush();
    assert.equal(f.requests.length, 1);
    assert.deepEqual(f.h.value.sessions, [{ id: 'match' }]);
  } finally { f.close(); }
});

test('superseded list cache write cannot schedule stale prefetch', async () => {
  const f = fixture(); const writing = deferred(); const timers = new Map(); let id = 0;
  const oldSet = globalThis.setTimeout, oldClear = globalThis.clearTimeout;
  globalThis.setTimeout = (fn) => { timers.set(++id, fn); return id; };
  globalThis.clearTimeout = (key) => timers.delete(key);
  f.store.putRecord = () => writing.promise;
  try {
    f.h.value.refreshSessions(); await flush();
    f.requests[0].resolve({ sessions: [{ id: 'recent' }] }); await flush();
    f.h.value.refreshSessions('new'); await flush();
    f.requests[1].resolve({ results: [{ id: 'match' }] }); await flush();
    writing.resolve(); await flush();
    assert.equal(timers.size, 0);
    assert.deepEqual(f.h.value.sessions, [{ id: 'match' }]);
  } finally { f.close(); globalThis.setTimeout = oldSet; globalThis.clearTimeout = oldClear; }
});

test('cached recents restore pinned mode immediately after clearing search', async () => {
  const f = fixture();
  try {
    f.h.value.refreshSessions('query'); await flush();
    f.requests[0].resolve({ results: [{ id: 'match' }] }); await flush();
    f.store.getRecord = async () => ({ data: { sessions: [{ id: 'cached' }] } });
    f.h.value.refreshSessions(''); await flush();
    assert.deepEqual(f.h.value.sessions, [{ id: 'cached' }]);
    assert.equal(f.h.value.searching, false);
    assert.equal(f.h.value.sessionsLoading, true);
    f.requests[1].resolve({ sessions: [{ id: 'fresh' }] }); await flush();
  } finally { f.close(); }
});

test('a subsequent recent refresh waits for the previous cache write', async () => {
  const f = fixture(); const writing = deferred(); const writes = [];
  f.store.putRecord = async (row) => { writes.push(row.data.sessions); if (writes.length === 1) await writing.promise; };
  try {
    f.h.value.refreshSessions(); await flush();
    f.requests[0].resolve({ sessions: [{ id: 'first' }] }); await flush();
    f.h.value.refreshSessions(); await flush();
    assert.equal(f.requests.length, 1);
    writing.resolve(); await flush();
    assert.equal(f.requests.length, 2);
    f.requests[1].resolve({ sessions: [{ id: 'second' }] }); await flush();
    assert.deepEqual(writes, [[{ id: 'first' }], [{ id: 'second' }]]);
    assert.deepEqual(f.h.value.sessions, [{ id: 'second' }]);
  } finally { writing.resolve(); f.close(); }
});

test('stale pin closures and pending deletions cannot affect another profile', async () => {
  const f = fixture(); const deletion = deferred(); const calls = [];
  f.props.runtime.sessions.delete = () => deletion.promise;
  globalThis.fetch = async (url, options) => {
    if (options) { calls.push(JSON.parse(options.body)); return { ok: true }; }
    return { ok: true, json: async () => ({ pins: [{ sessionId: 'shared' }] }) };
  };
  try {
    await f.h.value.togglePin('shared'); await flush(); calls.length = 0;
    const oldToggle = f.h.value.togglePin;
    const pending = f.h.value.removeSession('shared');
    const nextRuntime = { sessions: {} };
    f.h.render({ ...f.props, runtime: nextRuntime, profile: 'two' }); await flush();
    oldToggle('shared'); deletion.resolve(); await pending; await flush();
    assert.deepEqual(calls, []);
    assert.deepEqual(f.h.value.pinnedIds, ['shared']);
  } finally { deletion.resolve(); f.close(); }
});

test('pending pin failure cannot roll back a switched profile or a later toggle', async () => {
  const f = fixture(); const pending = deferred(); const calls = [];
  globalThis.fetch = async (url, options) => {
    if (!options) return { ok: true, json: async () => ({ pins: [{ sessionId: 'shared' }] }) };
    calls.push(JSON.parse(options.body)); return calls.length === 1 ? pending.promise : { ok: true };
  };
  try {
    const first = f.h.value.togglePin('shared');
    f.h.render({ ...f.props, profile: 'two', runtime: { sessions: {} } }); await flush();
    pending.resolve({ ok: false, status: 500 }); await first; await flush();
    assert.deepEqual(f.h.value.pinnedIds, ['shared']);
    assert.equal(calls[0].profile, 'one');
  } finally { pending.resolve({ ok: false }); f.close(); }
});

test('a closure from before a profile round trip stays invalid', async () => {
  const f = fixture(); const writes = [];
  globalThis.fetch = async (url, options) => {
    if (options) { writes.push(JSON.parse(options.body)); return { ok: true }; }
    return { ok: true, json: async () => ({ pins: [] }) };
  };
  try {
    const stale = f.h.value.togglePin;
    f.h.render({ ...f.props, profile: 'two', runtime: { sessions: {} } }); await flush();
    f.h.render(f.props); await flush();
    await stale('shared');
    assert.deepEqual(writes, []);
    await f.h.value.togglePin('shared');
    assert.equal(writes.length, 1);
    assert.equal(writes[0].profile, 'one');
  } finally { f.close(); }
});

test('stale rename closure and completion do not mutate or refresh another profile', async () => {
  const f = fixture(); const pending = deferred(); let calls = 0;
  f.props.runtime.sessions.rename = () => { calls++; return pending.promise; };
  try {
    const rename = f.h.value.renameSession;
    const operation = rename('same-id', 'title');
    await flush();
    f.h.render({ ...f.props, profile: 'two', runtime: { sessions: {} } });
    await rename('same-id', 'stale');
    pending.resolve(); await operation; await flush();
    assert.equal(calls, 1);
    assert.equal(f.requests.length, 0);
  } finally { f.close(); }
});
