import { test } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { clearProfileAuthorizationDenial, denyProfileAuthorization, profileAuthorizationEpoch, useHermesSessions, useProfileSectionRefresh } from './useHermesSessions.js';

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
    try { value = useHermesSessions(props); useProfileSectionRefresh(props.sectionActive ?? true, value); } finally { internals.H = previous; }
    effects.forEach((f) => f()); return value;
  }
  return { render: HookRender, get value() { return value; }, unmount() { mounted = false; slots.forEach((s) => s?.cleanup?.()); } };
}
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
test('launch and named default authorization are isolated in mounted lists', async () => {
  const f = fixture();
  const launch = harness({ ...f.props, profile: '' });
  const named = harness({ ...f.props, profile: 'default' });
  launch.render(); named.render();
  try {
    const namedEpoch = profileAuthorizationEpoch('default');
    denyProfileAuthorization(''); await flush();
    assert.equal(launch.value.sessionsError, 'Session authorization failed');
    assert.equal(named.value.sessionsError, null);
    assert.equal(profileAuthorizationEpoch('default'), namedEpoch);
    clearProfileAuthorizationDenial('');
    const launchEpoch = profileAuthorizationEpoch('');
    denyProfileAuthorization('default'); await flush();
    assert.equal(profileAuthorizationEpoch(''), launchEpoch);
    assert.equal(named.value.sessionsError, 'Session authorization failed');
  } finally {
    clearProfileAuthorizationDenial(''); clearProfileAuthorizationDenial('default');
    launch.unmount(); named.unmount(); f.close();
  }
});
test('deletion reports its captured owner immediately after success even after a profile switch', async () => {
  const f = fixture(); const pending = deferred(); const notifications = [];
  f.props.runtime.sessions.delete = () => pending.promise;
  f.h.render({ ...f.props, onSessionDeleted: (...args) => notifications.push(args) });
  try {
    const removal = f.h.value.removeSession('shared');
    f.h.render({ ...f.props, profile: 'two' });
    pending.resolve(); await removal; await flush();
    assert.deepEqual(notifications, [['one', 'shared']]);
  } finally { f.close(); }
});
test('failed deletion does not report success', async () => {
  const f = fixture(); const notifications = [];
  f.props.runtime.sessions.delete = async () => { throw Error('delete failed'); };
  f.h.render({ ...f.props, onSessionDeleted: (...args) => notifications.push(args) });
  try {
    await assert.rejects(f.h.value.removeSession('shared'), /delete failed/);
    assert.deepEqual(notifications, []);
  } finally { f.close(); }
});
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

test('profile section resets the real submitted search when ownership changes', async () => {
  const f = fixture();
  try {
    f.props.sectionActive = false; f.h.render(); await flush();
    f.requests.at(-1).resolve({ sessions: [{ id: 'recent' }] }); await flush();
    f.h.value.setQuery('needle'); f.h.value.refreshSessions('needle'); await flush();
    f.requests.at(-1).resolve({ results: [{ id: 'match' }] }); await flush();
    assert.equal(f.h.value.searching, true);
    f.props.sectionActive = true; f.h.render(); await flush();
    f.props.sectionActive = false; f.h.render(); await flush();
    assert.equal(f.requests.at(-1).type, 'list');
    f.requests.at(-1).resolve({ sessions: [{ id: 'recent' }] }); await flush();
    assert.equal(f.h.value.query, '');
    assert.equal(f.h.value.searching, false);
    assert.deepEqual(f.h.value.sessions, [{ id: 'recent' }]);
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
    const nextCalls = []; const nextRuntime = { sessions: { list() { nextCalls.push('list'); return Promise.resolve({ sessions: [{ id: 'new-profile' }] }); }, search(q) { nextCalls.push(q); return Promise.resolve({ results: [] }); } } };
    f.h.render({ ...f.props, runtime: nextRuntime, profile: 'two' }); await flush();
    f.h.value.refreshSessions(); await flush();
    assert.deepEqual(nextCalls, ['list']);
    assert.equal(f.h.value.query, '');
    f.requests[2].resolve({ results: [{ id: 'wrong-profile' }] }); await flush();
    assert.deepEqual(f.h.value.sessions, [{ id: 'new-profile' }]);
  } finally { f.close(); }
});

test('a second mounted profile list can refresh pins after the active list changes them', async () => {
  const f = fixture();
  let pins = [];
  globalThis.fetch = async (_url, options) => {
    if (options?.method === 'POST') { const { sessionId, pinned } = JSON.parse(options.body); pins = pinned ? [...pins, sessionId] : pins.filter(id => id !== sessionId); }
    return { ok: true, json: async () => ({ pins: pins.map(sessionId => ({ sessionId })) }) };
  };
  const sibling = harness(f.props); sibling.render();
  try {
    await flush();
    await f.h.value.togglePin('owned'); await flush();
    assert.deepEqual(sibling.value.pinnedIds, []);
    await sibling.value.refreshPins(); await flush();
    assert.deepEqual(sibling.value.pinnedIds, ['owned']);
  } finally { sibling.unmount(); f.close(); }
});

test('only a current live roster is admitted, never the cached list', async () => {
  const f = fixture(); const admitted = []; let reads = 0;
  f.store.getRecord = async () => { reads++; return { data: { sessions: [{ id: 'cached' }] } }; };
  f.h.render({ ...f.props, onAuthenticatedRoster: (profile, rows) => admitted.push({ profile, rows }) });
  try {
    f.h.value.refreshSessions(); await flush();
    assert.equal(reads, 0);
    assert.deepEqual(f.h.value.sessions, []);
    f.requests[0].resolve({ sessions: [{ id: 'verified' }] }); await flush();
    assert.deepEqual(admitted, [{ profile: 'one', rows: [{ id: 'verified' }] }]);
    assert.deepEqual(f.h.value.sessions, [{ id: 'verified' }]);
  } finally { f.close(); }
});

test('sibling denial clears both views and fences a late roster and stale denial', async () => {
  const f = fixture(); const sibling = harness(f.props); sibling.render();
  const admitted = [];
  f.h.render({ ...f.props, onAuthenticatedRoster: (profile, rows) => admitted.push(rows) });
  try {
    f.h.value.refreshSessions(); sibling.value.refreshSessions(); await flush();
    f.requests[0].reject(Error('403: forbidden')); await flush();
    assert.equal(f.h.value.sessionsError, 'Session authorization failed');
    assert.equal(sibling.value.sessionsError, 'Session authorization failed');
    f.requests[1].resolve({ sessions: [{ id: 'stale' }] }); await flush();
    assert.deepEqual(sibling.value.sessions, []);
    assert.deepEqual(admitted, []);
    sibling.value.refreshSessions(); await flush();
    f.requests[2].resolve({ sessions: [{ id: 'recovered' }] }); await flush();
    assert.deepEqual(sibling.value.sessions, [{ id: 'recovered' }]);
  } finally { sibling.unmount(); f.close(); }
});

test('denial fences an in-flight prefetch and its later authorization failure', async () => {
  const f = fixture(); const pending = deferred(); const writes = []; const snapshots = [];
  let timer; const oldSet = globalThis.setTimeout, oldClear = globalThis.clearTimeout;
  globalThis.setTimeout = (fn) => { timer = fn; return 1; };
  globalThis.clearTimeout = () => { timer = null; };
  f.store.putRecord = async (record) => writes.push(record);
  f.props.runtime.sessions.getMessages = () => pending.promise;
  f.h.render({ ...f.props, onPrefetchSnapshot: (...args) => snapshots.push(args) });
  try {
    f.h.value.refreshSessions(); await flush();
    f.requests[0].resolve({ sessions: [{ id: 'recent' }] }); await flush();
    const run = timer(); await flush();
    denyProfileAuthorization('one'); await flush();
    f.h.value.refreshSessions(); await flush();
    f.requests[1].resolve({ sessions: [{ id: 'recovered' }] }); await flush();
    pending.reject(Error('403: old prefetch')); await run; await flush();
    assert.deepEqual(f.h.value.sessions, [{ id: 'recovered' }]);
    assert.equal(f.h.value.sessionsError, null);
    assert.deepEqual(writes, []);
    assert.deepEqual(snapshots, []);
  } finally { f.close(); globalThis.setTimeout = oldSet; globalThis.clearTimeout = oldClear; }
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


test('deletion after a profile round trip replaces the current flight', async () => {
  const f = fixture(); const deletion = deferred(); const admitted = [];
  f.props.runtime.sessions.delete = () => deletion.promise;
  const props = { ...f.props, onAuthenticatedRoster: (profile, rows) => admitted.push({ profile, rows }) };
  f.h.render(props);
  try {
    const removing = f.h.value.removeSession('shared');
    f.h.render({ ...props, profile: 'two' });
    f.h.render(props); await flush();
    f.h.value.refreshSessions(); await flush();
    deletion.resolve(); await removing; await flush();
    assert.equal(f.requests.length, 2);
    f.requests[1].resolve({ sessions: [{ id: 'survivor' }] }); await flush();
    f.requests[0].resolve({ sessions: [{ id: 'shared' }, { id: 'survivor' }] }); await flush();
    assert.deepEqual(f.h.value.sessions, [{ id: 'survivor' }]);
    assert.equal(f.h.value.sessionsLoading, false);
    assert.deepEqual(admitted, [{ profile: 'one', rows: [{ id: 'survivor' }] }]);
  } finally { deletion.resolve(); f.close(); }
});

test('same-owner deletion starts only one replacement list', async () => {
  const f = fixture(); const deletion = deferred();
  f.props.runtime.sessions.delete = () => deletion.promise;
  try {
    const removing = f.h.value.removeSession('shared');
    f.h.value.refreshSessions(); await flush();
    deletion.resolve(); await flush();
    assert.equal(f.requests.length, 2);
    f.requests[1].resolve({ sessions: [{ id: 'survivor' }] });
    await removing; await flush();
    f.requests[0].resolve({ sessions: [{ id: 'shared' }, { id: 'survivor' }] }); await flush();
    assert.deepEqual(f.h.value.sessions, [{ id: 'survivor' }]);
    assert.equal(f.h.value.sessionsLoading, false);
  } finally { deletion.resolve(); f.close(); }
});

for (const query of ['', 'needle']) for (const order of ['before', 'after']) test(`confirmed deletion preserves sibling ${query ? 'search' : 'list'} when response arrives ${order}`, async () => {
  const f = fixture(); const deletion = deferred(); const admitted = [];
  f.props.runtime.sessions.delete = () => deletion.promise;
  const sibling = harness({ ...f.props, onAuthenticatedRoster: (_profile, rows) => admitted.push(rows) }); sibling.render();
  const rows = [{ id: 'shared' }, { id: 'survivor' }];
  const response = query ? { results: rows } : { sessions: rows };
  try {
    const removing = f.h.value.removeSession('shared');
    f.h.render({ ...f.props, profile: 'two' });
    sibling.value.refreshSessions(query); await flush();
    const old = f.requests.at(-1);
    if (order === 'before') { old.resolve(response); await flush(); }
    deletion.resolve(); await removing; await flush();
    if (order === 'after') {
      assert.equal(f.requests.length, 2);
      assert.equal(f.requests[1].type, query ? 'search' : 'list');
      if (query) assert.equal(f.requests[1].query, query);
      f.requests[1].resolve(query ? { results: [{ id: 'survivor' }] } : { sessions: [{ id: 'survivor' }] }); await flush();
      old.resolve(response); await flush();
      if (!query) assert.deepEqual(admitted, [[{ id: 'survivor' }]]);
    }
    assert.deepEqual(sibling.value.sessions, [{ id: 'survivor' }]);
    assert.equal(sibling.value.sessionsLoading, false);
  } finally { deletion.resolve(); sibling.unmount(); f.close(); }
});

test('authorization denial fences both a replacement roster and its stale predecessor', async () => {
  const f = fixture(); const deletion = deferred(); const admitted = [];
  f.props.runtime.sessions.delete = () => deletion.promise;
  const sibling = harness({ ...f.props, onAuthenticatedRoster: (_profile, rows) => admitted.push(rows) }); sibling.render();
  try {
    const removing = f.h.value.removeSession('shared');
    f.h.render({ ...f.props, profile: 'two' });
    sibling.value.refreshSessions(); await flush();
    deletion.resolve(); await removing; await flush();
    assert.equal(f.requests.length, 2);
    denyProfileAuthorization('one'); await flush();
    f.requests[1].resolve({ sessions: [{ id: 'survivor' }] });
    f.requests[0].resolve({ sessions: [{ id: 'shared' }, { id: 'survivor' }] }); await flush();
    assert.deepEqual(sibling.value.sessions, []);
    assert.deepEqual(admitted, []);
    assert.equal(sibling.value.sessionsError, 'Session authorization failed');
  } finally { clearProfileAuthorizationDenial('one'); deletion.resolve(); sibling.unmount(); f.close(); }
});

test('deletion notification affects only the captured profile when another list becomes active', async () => {
  const f = fixture(); const deletion = deferred();
  f.props.runtime.sessions.delete = () => deletion.promise;
  const other = harness({ ...f.props, profile: 'two' }); other.render();
  try {
    other.value.refreshSessions(); await flush();
    f.requests.at(-1).resolve({ sessions: [{ id: 'shared' }] }); await flush();
    const removing = f.h.value.removeSession('shared');
    f.h.render({ ...f.props, profile: 'two' });
    const active = harness({ ...f.props, sectionActive: false }); active.render({ ...f.props, sectionActive: true });
    await flush();
    deletion.resolve(); await removing; await flush();
    assert.deepEqual(other.value.sessions, [{ id: 'shared' }]);
    assert.equal(active.value.sessionsLoading, false);
    active.unmount();
  } finally { deletion.resolve(); other.unmount(); f.close(); }
});
