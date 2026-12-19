import { test } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { useHermesModels } from './useHermesModels.js';

function harness(props) {
  const internals = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const slots = [];
  let index = 0;
  let effects = [];
  let value;
  let mounted = true;
  let scheduled = false;
  const sameDeps = (a, b) => a.length === b.length && a.every((v, n) => Object.is(v, b[n]));
  const dispatcher = {
    useRef(initial) { const i = index++; return slots[i] ||= { current: initial }; },
    useState(initial) {
      const i = index++;
      if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial;
      return [slots[i], (v) => {
        const next = typeof v === 'function' ? v(slots[i]) : v;
        if (Object.is(next, slots[i])) return;
        slots[i] = next;
        if (!scheduled) { scheduled = true; queueMicrotask(() => { scheduled = false; if (mounted) HookRender(); }); }
      }];
    },
    useCallback(fn) { index++; return fn; },
    useMemo(fn, deps) {
      const i = index++;
      const old = slots[i];
      if (!old || !sameDeps(deps, old.deps)) slots[i] = { deps, value: fn() };
      return slots[i].value;
    },
    useEffect(fn, deps) {
      const i = index++;
      const old = slots[i];
      if (!old || !sameDeps(deps, old.deps)) effects.push(() => { old?.cleanup?.(); slots[i] = { deps, cleanup: fn() }; });
    },
  };
  function HookRender(next = props) {
    props = next; index = 0; effects = [];
    const previous = internals.H; internals.H = dispatcher;
    try { value = useHermesModels(props); } finally { internals.H = previous; }
    effects.forEach((f) => f());
    return value;
  }
  return {
    render: HookRender,
    current: () => value,
    unmount: () => { mounted = false; slots.forEach((s) => s?.cleanup?.()); },
  };
}

const fast = (state) => state.models.groups.find(group => group.slug === 'tier')?.models.find(model => model.tier === 'fast') || null;

const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

function makeRuntime(optionsFn) {
  return {
    connectionState: 'open',
    models: { options: optionsFn },
    config: { async set() { return {}; } },
  };
}

test('stays loading across profile switch until new runtime catalog settles, and recovers on options error', async () => {
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/api/llm-tiers')) {
      return { ok: true, async json() { return { tiers: [{ tier: 'fast', model: 'gemini-4-hydrogen' }] }; } };
    }
    throw new Error(`unexpected fetch: ${url}`);
  };

  let resolveDval;
  const defaultRt = makeRuntime(async () => ({
    provider: 'litellm',
    model: 'gemini-4-hydrogen',
    providers: [{ slug: 'litellm', authenticated: true, is_current: true, models: ['gemini-4-hydrogen'] }],
  }));
  const dvalRt = makeRuntime(() => new Promise((resolve) => { resolveDval = resolve; }));

  let failOnce = true;
  const flakyRt = makeRuntime(async () => {
    if (failOnce) { failOnce = false; throw new Error('503'); }
    return {
      provider: 'alibaba',
      model: 'qwen3.8-flash',
      providers: [{ slug: 'alibaba', authenticated: true, is_current: true, models: ['gemini-4-hydrogen'] }],
    };
  });

  const baseProps = {
    currentModel: '',
    currentProvider: '',
    sessionId: '',
    ready: false,
    generation: 1,
    getGeneration: () => 1,
    pendingModel: null,
    setPendingModel() {},
    onApplied() {},
  };

  const instance = harness({ ...baseProps, runtime: defaultRt });
  try {
    let state = instance.render();
    assert.equal(state.loading, true, 'initial unready render must report loading');
    assert.equal(fast(state), null);

    state = instance.render({ ...baseProps, runtime: defaultRt, ready: true });
    await flush();
    state = instance.current();
    assert.equal(state.loading, false);
    assert.equal(fast(state)?.id, 'gemini-4-hydrogen');
    assert.equal(fast(state)?.provider, 'litellm');

    // Profile switch: ready flips false synchronously before new socket opens.
    state = instance.render({ ...baseProps, runtime: dvalRt, ready: false });
    assert.equal(state.loading, true, 'profile switch must immediately report loading before ready=true');
    assert.equal(fast(state), null);

    state = instance.render({ ...baseProps, runtime: dvalRt, ready: true });
    await flush();
    state = instance.current();
    assert.equal(state.loading, true, 'must remain loading while new profile model.options is pending');

    resolveDval({
      provider: 'openai-codex',
      model: 'gpt-6.2-sol',
      providers: [
        { slug: 'openai-codex', authenticated: true, is_current: true, models: ['gpt-6.2-sol'] },
        { slug: 'alibaba', authenticated: true, is_current: false, models: ['gemini-4-hydrogen'] },
      ],
    });
    await flush();
    state = instance.current();
    assert.equal(state.loading, false);
    assert.equal(fast(state)?.id, 'gemini-4-hydrogen');
    assert.equal(fast(state)?.provider, 'alibaba');

    // Options failure settles loading to false without locking out future retries on reconnect.
    state = instance.render({ ...baseProps, runtime: flakyRt, ready: true });
    await flush();
    state = instance.current();
    assert.equal(state.loading, false);
    assert.equal(fast(state), null);

    instance.render({ ...baseProps, runtime: flakyRt, ready: false });
    instance.render({ ...baseProps, runtime: flakyRt, ready: true });
    await flush();
    state = instance.current();
    assert.equal(state.loading, false);
    assert.equal(fast(state)?.id, 'gemini-4-hydrogen');
  } finally {
    instance.unmount();
    globalThis.fetch = oldFetch;
  }
});


test('returning to a settled runtime ignores pending or failed other runtimes and late replies', async () => {
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, async json() { return { tiers: [{ tier: 'fast', model: 'fixture-a' }] }; } });
  let resolveB;
  const a = makeRuntime(async () => ({ provider: 'first', model: 'fixture-a', providers: [{ slug: 'first', models: ['fixture-a'] }] }));
  const b = makeRuntime(() => new Promise(resolve => { resolveB = resolve; }));
  const failed = makeRuntime(async () => { throw new Error('offline'); });
  const props = { runtime: a, ready: true, generation: 1, getGeneration: () => 1, pendingModel: null, setPendingModel() {}, onApplied() {} };
  const instance = harness(props);
  try {
    instance.render(); await flush();
    assert.equal(instance.current().loading, false);
    instance.render({ ...props, runtime: b }); await flush();
    assert.equal(instance.current().loading, true);
    instance.render(props); await flush();
    assert.equal(instance.current().loading, false, 'return from pending runtime');
    resolveB({ provider: 'other', providers: [{ slug: 'other', models: ['fixture-a'] }] }); await flush();
    assert.equal(fast(instance.current())?.provider, 'first', 'late response cannot replace active catalog');
    instance.render({ ...props, runtime: failed }); await flush();
    assert.equal(instance.current().loading, false, 'failure settles');
    instance.render(props); await flush();
    assert.equal(instance.current().loading, false, 'return from failed runtime');
    assert.equal(fast(instance.current())?.provider, 'first');
  } finally { instance.unmount(); globalThis.fetch = oldFetch; }
});

test('stale ready on a runtime swap waits for the new runtime to open', async () => {
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, async json() { return { tiers: [] }; } });
  let calls = 0;
  let resolveCatalog;
  const a = makeRuntime(async () => ({}));
  const b = makeRuntime(() => { calls++; return new Promise(resolve => { resolveCatalog = resolve; }); });
  b.connectionState = 'idle';
  const props = { runtime: a, ready: true, generation: 1, getGeneration: () => 1, pendingModel: null, setPendingModel() {}, onApplied() {} };
  const instance = harness(props);
  try {
    instance.render(); await flush();
    instance.render({ ...props, runtime: b }); await flush();
    assert.equal(calls, 0, 'stale ready must not request a closed runtime');
    assert.equal(instance.current().loading, true);
    b.connectionState = 'connecting';
    instance.render({ ...props, runtime: b, ready: false });
    b.connectionState = 'open';
    instance.render({ ...props, runtime: b }); await flush();
    assert.equal(calls, 1);
    assert.equal(instance.current().loading, true);
    resolveCatalog({}); await flush();
    assert.equal(instance.current().loading, false);
  } finally { instance.unmount(); globalThis.fetch = oldFetch; }
});

test('reconnect retry is loading and abandoned requests cannot settle a later retry', async () => {
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, async json() { return { tiers: [] }; } });
  const pending = [];
  let calls = 0;
  const a = makeRuntime(() => {
    calls++;
    if (calls === 1) return Promise.reject(new Error('offline'));
    return new Promise(resolve => pending.push(resolve));
  });
  const b = makeRuntime(async () => ({}));
  const props = { runtime: a, ready: true, generation: 1, getGeneration: () => 1, pendingModel: null, setPendingModel() {}, onApplied() {} };
  const instance = harness(props);
  try {
    instance.render(); await flush();
    assert.equal(instance.current().loading, false, 'failure settles');
    a.connectionState = 'closed';
    instance.render({ ...props, ready: false });
    a.connectionState = 'open';
    instance.render(props); await flush();
    assert.equal(instance.current().loading, true, 'retry is pending');
    instance.render({ ...props, runtime: b }); await flush();
    instance.render(props); await flush();
    assert.equal(calls, 3, 'return starts a fresh request');
    pending[0]({}); await flush();
    assert.equal(instance.current().loading, true, 'abandoned request cannot settle current retry');
    pending[1]({}); await flush();
    assert.equal(instance.current().loading, false);
  } finally { instance.unmount(); globalThis.fetch = oldFetch; }
});
