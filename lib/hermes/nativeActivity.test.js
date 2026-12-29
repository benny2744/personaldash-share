import test from 'node:test';
import assert from 'node:assert/strict';
import { createNativeActivityController, nativeActivityStatus, mergeNativeActivity } from './nativeActivity.js';
import { createRequire, Module } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const row = (id, turns = 0, subagents = 0, background = 0) => ({ session_id: id, turns, subagents, background });

test('roster polls, fences events, reconciles and expires without another render', async () => {
  const requests = []; let current;
  const c = createNativeActivityController({ runtime: { activity: { roster: () => new Promise((resolve, reject) => requests.push({ resolve, reject })) } }, publish: (rows) => { current = rows; }, pollMs: 10000, ttlMs: 30 });
  c.connection('open');
  c.refresh(); assert.equal(requests.length, 1);
  requests[0].resolve({ sessions: [row('a', 1), row('b', 0, 1)] }); await tick();
  assert.equal(nativeActivityStatus(current.a).label, 'Working');
  assert.match(nativeActivityStatus(current.b).label, /Background work/);
  c.refresh(); c.event({ type: 'message.complete', session_id: 'a' });
  requests[1].resolve({ sessions: [row('a', 1), row('b', 0, 1)] }); await tick();
  assert.equal(current.a, undefined); assert.ok(current.b);
  c.refresh(); requests[2].resolve({ sessions: [row('a', 1)] }); await tick();
  assert.ok(current.a); assert.equal(current.b, undefined);
  await new Promise((resolve) => setTimeout(resolve, 45)); assert.deepEqual(current, {});
  c.dispose();
});

test('live completion fences the bound stored row and an in-flight roster', async () => {
  const requests = []; let current;
  const c = createNativeActivityController({ runtime: { activity: { roster: () => new Promise((resolve) => requests.push(resolve)) } },
    binding: () => ({ liveSessionId: 'live-a', storedSessionId: 'stored-a' }), publish: (rows) => { current = rows; } });
  c.connection('open'); requests[0]({ sessions: [row('stored-a', 1)] }); await tick();
  assert.ok(current['stored-a']);
  c.refresh(); c.event({ type: 'message.complete', session_id: 'live-a' });
  assert.equal(current['stored-a'], undefined);
  requests[1]({ sessions: [row('stored-a', 1)] }); await tick();
  assert.equal(current['stored-a'], undefined);
  c.dispose();
});

test('an inactive completion fences the stored row against a stale roster', async () => {
  const requests = []; let current;
  const c = createNativeActivityController({
    runtime: { activity: { roster: () => new Promise((resolve) => requests.push(resolve)) } },
    binding: () => ({ liveSessionId: 'live-a', storedSessionId: 'stored-a', aliases: { 'live-b': 'stored-b' } }),
    publish: (rows) => { current = rows; },
  });
  c.connection('open');
  requests[0]({ sessions: [row('stored-b', 1)] }); await tick();
  assert.ok(current['stored-b']);
  c.refresh();
  c.event({ type: 'message.complete', session_id: 'live-b' });
  assert.equal(current['stored-b'], undefined);
  requests[1]({ sessions: [row('stored-b', 1)] }); await tick();
  assert.equal(current['stored-b'], undefined);
  c.dispose();
});

test('disconnect, unsupported and old generation responses cannot publish positives', async () => {
  const requests = []; let current;
  const c = createNativeActivityController({ runtime: { activity: { roster: () => new Promise((resolve, reject) => requests.push({ resolve, reject })) } }, publish: (rows) => { current = rows; }, pollMs: 10000 });
  c.connection('open'); c.connection('closed'); requests[0].resolve({ sessions: [row('a', 1)] }); await tick(); assert.deepEqual(current, {});
  c.connection('open'); requests[1].resolve({ sessions: [row('a', 1)] }); await tick(); assert.ok(current.a);
  c.refresh(); requests[2].reject(Object.assign(new Error('unsupported'), { code: -32601 })); await tick(); assert.deepEqual(current, {});
  c.refresh(); c.dispose(); requests[3].resolve({ sessions: [row('a', 1)] }); await tick(); assert.deepEqual(current, {});
});

test('timed-out requests are aborted and failed polls expire prior positives', async () => {
  let current, signal, calls = 0;
  const c = createNativeActivityController({
    runtime: { activity: { roster: ({ signal: s }) => {
      signal = s; calls += 1;
      return calls === 1 ? Promise.resolve({ sessions: [row('a', 1)] }) : new Promise(() => {});
    } } },
    publish: (rows) => { current = rows; }, pollMs: 1000, timeoutMs: 10, ttlMs: 35,
  });
  c.connection('open'); await tick(); assert.ok(current.a);
  c.refresh(); await new Promise((resolve) => setTimeout(resolve, 15)); assert.equal(signal.aborted, true);
  await new Promise((resolve) => setTimeout(resolve, 30)); assert.deepEqual(current, {});
  c.dispose();
});

test('missing turns is compatible and native positives do not certify completion', async () => {
  let current;
  const c = createNativeActivityController({ runtime: { activity: { roster: async () => ({ sessions: [{ session_id: 'x', subagents: 1, background: 0 }] }) } }, publish: (rows) => { current = rows; } });
  c.connection('open'); await tick();
  const native = nativeActivityStatus(current.x);
  assert.match(native.label, /Background work/);
  // Live roster evidence beats a bare complete label but never certifies
  // completion — the merged result stays a working/background signal.
  const merged = mergeNativeActivity({ tone: 'complete', label: 'finished' }, native);
  assert.notEqual(merged.tone, 'complete');
  assert.match(merged.label, /Background work/);
  assert.equal(mergeNativeActivity({ tone: 'attention', label: 'Reply needed' }, native).tone, 'attention');
  c.dispose();
});

test('sidebar lights use live evidence and retained unknown owners cannot select conversations', () => {
  const require = createRequire(import.meta.url);
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const { transformSync } = require('next/dist/build/swc');
  const cache = new Map();
  function load(filename) {
    if (cache.has(filename)) return cache.get(filename).exports;
    const mod = new Module(filename);
    cache.set(filename, mod);
    mod.filename = filename;
    const local = createRequire(filename);
    mod.require = (id) => {
      if (id.startsWith('@/') || id.startsWith('.')) {
        const target = local.resolve(id.startsWith('@/') ? path.join(root, id.slice(2)) : id);
        if (target.startsWith(root + path.sep) && target.endsWith('.js')) return load(target);
        return local(target);
      }
      return local(id);
    };
    mod._compile(transformSync(readFileSync(filename, 'utf8'), {
      filename, jsc: { parser: { syntax: 'ecmascript', jsx: true }, transform: { react: { runtime: 'automatic' } } },
      module: { type: 'commonjs' },
    }).code, filename);
    return mod.exports;
  }
  const Sidebar = load(path.join(root, 'components/hermes/SessionSidebar.js')).default;
  const React = require('react');
  const { renderToStaticMarkup } = require('react-dom/server');
  const tasks = Array.from({ length: 30 }, (_, i) => ({ session_id: `unknown-${i}`, state: 'unknown' }));
  tasks.push({ session_id: 'other', state: 'running', kind: 'turn' });
  const before = JSON.stringify(tasks);
  const chat = { profile: '', profiles: [], sidebarRuntime: () => ({ sessions: {} }), sidebarCacheStore: () => ({}),
    sessions: [{ id: 'selected', title: 'Selected' }, { id: 'other', title: 'Other' }], query: '', pinnedIds: [] };
  const props = { chat,
    activeId: 'selected', currentStatus: { tone: 'working', label: 'Working' },
    taskStatus: { status: 'fresh', tasks }, profiles: [], query: '' };
  const render = (nativeActivity) => renderToStaticMarkup(React.createElement(Sidebar, { ...props, chat: { ...chat, nativeActivity } }));
  const absent = render({});
  const conversationList = absent.slice(absent.indexOf('<ul'));
  assert.equal((conversationList.match(/aria-label="Working"/g) || []).length, 1);
  assert.equal((conversationList.match(/aria-label="Unknown"/g) || []).length, 1);
  assert.doesNotMatch(conversationList, /unknown-\d/);
  const diagnostics = absent.slice(absent.indexOf('<details'), absent.indexOf('</details>'));
  assert.doesNotMatch(diagnostics, /<button/);
  assert.equal((diagnostics.match(/unknown-\d+/g) || []).length, 30);
  const fresh = render({ other: { turns: 1, subagents: 0, background: 0 } });
  assert.equal((fresh.slice(fresh.indexOf('<ul')).match(/aria-label="Working"/g) || []).length, 2);
  assert.equal(JSON.stringify(tasks), before);
});
