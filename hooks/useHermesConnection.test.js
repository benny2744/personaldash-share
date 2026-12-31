import { test } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { useHermesConnection } from './useHermesConnection.js';

// Exercise the real hook lifecycle without a browser renderer.
function harness(props) {
  const internals = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const slots = [];
  let index = 0;
  let effects = [];
  let value;
  let mounted = true;
  let scheduled = false;
  const dispatcher = {
    useRef(initial) { const i = index++; return slots[i] ||= { current: initial }; },
    useState(initial) {
      const i = index++;
      if (!(i in slots)) slots[i] = initial;
      return [slots[i], (v) => {
        const next = typeof v === 'function' ? v(slots[i]) : v;
        if (Object.is(next, slots[i])) return;
        slots[i] = next;
        if (!scheduled) { scheduled = true; queueMicrotask(() => { scheduled = false; if (mounted) HookRender(); }); }
      }];
    },
    useCallback(fn) { index++; return fn; },
    useEffect(fn, deps) {
      const i = index++;
      const old = slots[i];
      if (!old || deps.some((v, n) => v !== old.deps[n])) effects.push(() => { old?.cleanup?.(); slots[i] = { deps, cleanup: fn() }; });
    },
  };
  function HookRender(next = props) {
    props = next; index = 0; effects = [];
    const previous = internals.H; internals.H = dispatcher;
    try { value = useHermesConnection(props); } finally { internals.H = previous; }
    effects.forEach((f) => f());
    return value;
  }
  return { render: HookRender, unmount: () => { mounted = false; slots.forEach((s) => s?.cleanup?.()); } };
}

function runtime(connect) {
  let handler; return { connectionState: 'closed', async connect() { await connect(); this.emit('open'); }, emit(state) { this.connectionState = state; handler?.(state); }, disconnect() { this.connectionState = 'closed'; }, onConnectionState(fn) { handler = fn; return () => { handler = null; }; }, onEvent() { return () => {}; }, lastCloseDiagnostic() { return ''; } };
}
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

test('bootstrap failure retries and initializes the fresh workspace', async () => {
  const timers = new Map(); let id = 0; let calls = 0; let initialized = 0;
  const oldSet = globalThis.setTimeout, oldClear = globalThis.clearTimeout;
  const oldDocument = globalThis.document, oldWindow = globalThis.window;
  globalThis.setTimeout = (fn) => { timers.set(++id, fn); return id; };
  globalThis.clearTimeout = (key) => timers.delete(key);
  globalThis.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  const instance = harness({ runtime: runtime(async () => { if (++calls === 1) throw Error('503'); }), cacheStore: () => ({}), getSnapshot: () => ({}), resumeSessionRef: { current: null }, onConnected: () => { initialized++; } });
  try {
    instance.render(); await flush();
    assert.equal(calls, 1);
    assert.equal(timers.size, 1, 'bootstrap failure must schedule a retry');
    const retry = [...timers.values()][0]; timers.clear(); retry(); await flush();
    assert.equal(calls, 2); assert.equal(initialized, 1);
  } finally { instance.unmount(); globalThis.setTimeout = oldSet; globalThis.clearTimeout = oldClear; globalThis.document = oldDocument; globalThis.window = oldWindow; }
});


test('profile swap cancels old retry and ignores old asynchronous failure', async () => {
  const timers = new Map(); let id = 0; let rejectOld; let newCalls = 0; let initialized = 0;
  const oldSet = globalThis.setTimeout, oldClear = globalThis.clearTimeout;
  const oldDocument = globalThis.document, oldWindow = globalThis.window;
  globalThis.setTimeout = (fn) => { timers.set(++id, fn); return id; };
  globalThis.clearTimeout = (key) => timers.delete(key);
  globalThis.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  const cacheStore = () => ({});
  const props = { runtime: runtime(() => new Promise((_, reject) => { rejectOld = reject; })), cacheStore, getSnapshot: () => ({}), resumeSessionRef: { current: null }, onConnected: () => { initialized++; } };
  const instance = harness(props);
  try {
    instance.render(); await flush();
    instance.render({ ...props, runtime: runtime(async () => { if (++newCalls === 1) throw Error('503 new'); }) }); await flush();
    assert.equal(timers.size, 1);
    rejectOld(Error('old failure')); await flush();
    assert.equal(timers.size, 1);
    const retry = [...timers.values()][0]; timers.clear(); retry(); await flush();
    assert.equal(newCalls, 2); assert.equal(initialized, 1);
    instance.unmount(); assert.equal(timers.size, 0);
  } finally { globalThis.setTimeout = oldSet; globalThis.clearTimeout = oldClear; globalThis.document = oldDocument; globalThis.window = oldWindow; }
});


test('profile change clears pending timer and reconnect later resumes owned session', async () => {
  const timers = new Map(); let id = 0; let resumed; let initialized = 0;
  const oldSet = globalThis.setTimeout, oldClear = globalThis.clearTimeout;
  const oldDocument = globalThis.document, oldWindow = globalThis.window;
  globalThis.setTimeout = (fn) => { timers.set(++id, fn); return id; };
  globalThis.clearTimeout = (key) => timers.delete(key);
  globalThis.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  const props = { runtime: runtime(async () => { throw Error('503'); }), cacheStore: () => ({}), getSnapshot: () => ({ storedSessionId: 'owned', running: true }), resumeSessionRef: { current: async (...args) => { resumed = args; } }, onConnected: () => { initialized++; } };
  const instance = harness(props);
  try {
    instance.render(); await flush(); assert.equal(timers.size, 1);
    const next = runtime(async () => {});
    instance.render({ ...props, runtime: next }); await flush();
    assert.equal(timers.size, 0); assert.equal(initialized, 1);
    next.emit('closed'); assert.equal(timers.size, 1);
    const retry = [...timers.values()][0]; timers.clear(); retry(); await flush();
    assert.deepEqual(resumed, ['owned', { afterDisconnect: true, reconnect: true }]);
    next.emit('closed'); assert.equal(timers.size, 1);
    instance.unmount(); assert.equal(timers.size, 0);
  } finally { globalThis.setTimeout = oldSet; globalThis.clearTimeout = oldClear; globalThis.document = oldDocument; globalThis.window = oldWindow; }
});

const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };

test('an open clears the prior recovery intent before a later disconnect', async () => {
  const timers = new Map(); let id = 0; const resumed = [];
  const old = [globalThis.setTimeout, globalThis.clearTimeout, globalThis.document, globalThis.window];
  globalThis.setTimeout = fn => { timers.set(++id, fn); return id; };
  globalThis.clearTimeout = key => timers.delete(key);
  globalThis.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  let snapshot = { storedSessionId: 'A', manualGeneration: 0, manualPending: false };
  const rt = runtime(async () => {});
  const instance = harness({ runtime: rt, cacheStore: () => ({}), getSnapshot: () => snapshot,
    resumeSessionRef: { current: async id => { resumed.push(id); } }, onConnected: async () => {} });
  try {
    instance.render(); await flush();
    rt.emit('closed'); rt.emit('open');
    snapshot = { storedSessionId: 'B', manualGeneration: 1, manualPending: false };
    rt.emit('closed');
    const [key, retry] = [...timers][0]; timers.delete(key); retry(); await flush();
    assert.deepEqual(resumed, ['B']);
  } finally { instance.unmount(); [globalThis.setTimeout, globalThis.clearTimeout, globalThis.document, globalThis.window] = old; }
});

test('failed manual selection while offline still rebinds the original owner', async () => {
  const timers = new Map(); let id = 0; const resumed = [];
  const old = [globalThis.setTimeout, globalThis.clearTimeout, globalThis.document, globalThis.window];
  globalThis.setTimeout = fn => { timers.set(++id, fn); return id; };
  globalThis.clearTimeout = key => timers.delete(key);
  globalThis.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  let snapshot = { storedSessionId: 'A', manualGeneration: 0, manualPending: false };
  const rt = runtime(async () => {});
  const instance = harness({ runtime: rt, cacheStore: () => ({}), getSnapshot: () => snapshot,
    resumeSessionRef: { current: async id => { resumed.push(id); } }, onConnected: async () => {} });
  try {
    instance.render(); await flush(); rt.emit('closed');
    snapshot = { storedSessionId: 'A', manualGeneration: 1, manualPending: false, rebindRequired: true };
    const [key, retry] = [...timers][0]; timers.delete(key); retry(); await flush();
    assert.deepEqual(resumed, ['A']);
  } finally { instance.unmount(); [globalThis.setTimeout, globalThis.clearTimeout, globalThis.document, globalThis.window] = old; }
});

test('manual selection during reconnect prevents restoring the previous owner', async () => {
  const timers = new Map(); let id = 0, resumed = 0; const pending = deferred();
  const old = [globalThis.setTimeout, globalThis.clearTimeout, globalThis.document, globalThis.window];
  globalThis.setTimeout = fn => { timers.set(++id, fn); return id; };
  globalThis.clearTimeout = key => timers.delete(key);
  globalThis.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  let calls = 0, snapshot = { storedSessionId: 'old', manualGeneration: 0, manualPending: false };
  const rt = runtime(async () => { if (++calls === 2) await pending.promise; });
  const instance = harness({ runtime: rt, cacheStore: () => ({}), getSnapshot: () => snapshot,
    resumeSessionRef: { current: async () => { resumed++; } }, onConnected: async () => {} });
  try {
    instance.render(); await flush(); rt.emit('closed');
    const [key, retry] = [...timers][0]; timers.delete(key); retry(); await flush();
    snapshot = { storedSessionId: 'new', manualGeneration: 1, manualPending: false };
    pending.resolve(); await flush();
    assert.equal(resumed, 0);
  } finally { instance.unmount(); [globalThis.setTimeout, globalThis.clearTimeout, globalThis.document, globalThis.window] = old; }
});

for (const phase of ['initialize', 'resume']) {
  test(`transient ${phase} failure retries even when the socket stays open`, async () => {
    const timers = new Map(); let id = 0, initialized = 0, resumed = 0;
    const old = [globalThis.setTimeout, globalThis.clearTimeout, globalThis.document, globalThis.window];
    globalThis.setTimeout = (fn) => { timers.set(++id, fn); return id; };
    globalThis.clearTimeout = (key) => timers.delete(key);
    globalThis.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };
    globalThis.window = { addEventListener() {}, removeEventListener() {} };
    const rt = runtime(async () => {});
    const instance = harness({ runtime: rt, cacheStore: () => ({}), getSnapshot: () => ({ storedSessionId: 'owned' }),
      resumeSessionRef: { current: async () => { if (++resumed === 1) throw Error('Transient resume failure'); } },
      onConnected: async () => { if (++initialized === 1 && phase === 'initialize') throw Error('Transient initialization failure'); } });
    const fire = async () => { assert.equal(timers.size, 1); const [key, fn] = [...timers][0]; timers.delete(key); fn(); await flush(); };
    try {
      instance.render(); await flush();
      if (phase === 'resume') { rt.emit('closed'); await fire(); }
      assert.equal(rt.connectionState, 'open');
      assert.ok(instance.render().bootstrapError);
      await fire();
      assert.equal(phase === 'initialize' ? initialized : resumed, 2);
      assert.equal(instance.render().bootstrapError, null);
    } finally { instance.unmount(); [globalThis.setTimeout, globalThis.clearTimeout, globalThis.document, globalThis.window] = old; }
  });
}

for (const phase of ['initialize', 'resume']) {
  test(`close during ${phase} retains retry after in-flight work`, async () => {
    const timers = new Map(); let id = 0, calls = 0, resumes = 0; const pending = deferred();
    const old = [globalThis.setTimeout, globalThis.clearTimeout, globalThis.document, globalThis.window];
    globalThis.setTimeout = (fn) => { timers.set(++id, fn); return id; };
    globalThis.clearTimeout = (key) => timers.delete(key);
    globalThis.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };
    globalThis.window = { addEventListener() {}, removeEventListener() {} };
    const rt = runtime(async () => { calls++; });
    const instance = harness({ runtime: rt, cacheStore: () => ({}), getSnapshot: () => ({ storedSessionId: 's' }),
      resumeSessionRef: { current: async () => { resumes++; if (phase === 'resume' && resumes === 1) await pending.promise; } },
      onConnected: async () => { if (phase === 'initialize') await pending.promise; } });
    const fire = async () => { assert.equal(timers.size, 1); const [key, fn] = [...timers][0]; timers.delete(key); fn(); await flush(); };
    try {
      instance.render(); await flush();
      if (phase === 'resume') { rt.emit('closed'); await fire(); assert.equal(resumes, 1); }
      rt.emit('closed'); await fire(); const before = calls;
      pending.resolve(); await flush();
      if (timers.size) await fire();
      assert.equal(calls, before + 1, 'lost reconnect after pending work');
      assert.equal(rt.connectionState, 'open');
    } finally { instance.unmount(); [globalThis.setTimeout, globalThis.clearTimeout, globalThis.document, globalThis.window] = old; }
  });
}

for (const ending of ['unmount', 'swap', 'recovered']) {
  test(`queued retry is discarded on ${ending}`, async () => {
    const timers = new Map(); let id = 0, oldCalls = 0, newCalls = 0; const pending = deferred();
    const old = [globalThis.setTimeout, globalThis.clearTimeout, globalThis.document, globalThis.window];
    globalThis.setTimeout = (fn) => { timers.set(++id, fn); return id; };
    globalThis.clearTimeout = (key) => timers.delete(key);
    globalThis.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };
    globalThis.window = { addEventListener() {}, removeEventListener() {} };
    const rt = runtime(async () => { oldCalls++; });
    const props = { runtime: rt, cacheStore: () => ({}), getSnapshot: () => ({}), resumeSessionRef: { current: null }, onConnected: () => pending.promise };
    const instance = harness(props);
    try {
      instance.render(); await flush(); rt.emit('closed');
      const [key, retry] = [...timers][0]; timers.delete(key); retry(); await flush();
      if (ending === 'unmount') instance.unmount();
      if (ending === 'swap') {
        const next = runtime(async () => { newCalls++; });
        instance.render({ ...props, runtime: next, onConnected: async () => {} }); await flush();
      }
      if (ending === 'recovered') rt.emit('open');
      pending.resolve(); await flush();
      assert.equal(timers.size, 0); assert.equal(oldCalls, 1);
      assert.equal(newCalls, ending === 'swap' ? 1 : 0);
    } finally { instance.unmount(); [globalThis.setTimeout, globalThis.clearTimeout, globalThis.document, globalThis.window] = old; }
  });
}

test('coming back online replaces a socket that still looks open and resumes the chat', async () => {
  const timers = new Map(); let id = 0, connects = 0, online; const resumes = [];
  const old = [globalThis.setTimeout, globalThis.clearTimeout, globalThis.document, globalThis.window];
  globalThis.setTimeout = (fn) => { timers.set(++id, fn); return id; };
  globalThis.clearTimeout = (key) => timers.delete(key);
  globalThis.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };
  globalThis.window = { addEventListener(type, fn) { if (type === 'online') online = fn; }, removeEventListener() {} };
  const rt = runtime(async () => { connects++; });
  rt.disconnect = () => rt.emit('closed');
  const instance = harness({ runtime: rt, getSnapshot: () => ({ storedSessionId: 'owned' }),
    resumeSessionRef: { current: async (...args) => { resumes.push(args); } }, onConnected: async () => {} });
  try {
    instance.render(); await flush();
    assert.equal(rt.connectionState, 'open');
    online(); await flush();
    assert.equal(connects, 2);
    assert.equal(timers.size, 0);
    assert.deepEqual(resumes, [['owned', { afterDisconnect: false, reconnect: true }]]);
  } finally { instance.unmount(); [globalThis.setTimeout, globalThis.clearTimeout, globalThis.document, globalThis.window] = old; }
});

test('a bootstrap denial belongs only to the runtime that produced it', async () => {
  const old = [globalThis.setTimeout, globalThis.clearTimeout, globalThis.document, globalThis.window];
  globalThis.setTimeout = () => 1;
  globalThis.clearTimeout = () => {};
  globalThis.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  const pending = deferred();
  const props = { runtime: runtime(async () => { throw Error('bootstrap failed (403)'); }), getSnapshot: () => ({}), resumeSessionRef: { current: null } };
  const instance = harness(props);
  try {
    instance.render(); await flush();
    assert.match(instance.render().bootstrapError, /403/);
    assert.equal(instance.render({ ...props, runtime: runtime(() => pending.promise) }).bootstrapError, null);
    await flush();
    assert.equal(instance.render().bootstrapError, null);
  } finally { instance.unmount(); [globalThis.setTimeout, globalThis.clearTimeout, globalThis.document, globalThis.window] = old; }
});
