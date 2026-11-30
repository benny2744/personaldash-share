import test from 'node:test';
import assert from 'node:assert/strict';
import * as status from './commandStatus.js';
import { createCommandCatalogCache } from './commandCatalogCache.js';

test('cache scopes runtime and session, retries failures, and discards invalidated in-flight responses', async () => {
  const cache = createCommandCatalogCache();
  let calls = 0;
  let resolveOld;
  const a = { commands: { catalog: (id) => {
    calls++;
    if (id === 'old') return new Promise((resolve) => { resolveOld = resolve; });
    if (id === 'fail' && calls === 4) return Promise.reject(new Error('offline'));
    return { id };
  } } };
  const b = { commands: { catalog: async (id) => ({ id, profile: 'b' }) } };
  assert.deepEqual(await cache.load(a, 'one'), { id: 'one' });
  assert.deepEqual(await cache.load(a, 'one'), { id: 'one' });
  assert.deepEqual(await cache.load(a, 'two'), { id: 'two' });
  assert.deepEqual(await cache.load(b, 'one'), { id: 'one', profile: 'b' });
  const old = cache.load(a, 'old');
  await Promise.resolve();
  cache.invalidate(a);
  resolveOld({ id: 'stale' });
  assert.equal(await old, null);
  assert.equal(await cache.load(a, 'fail'), null);
  assert.deepEqual(await cache.load(a, 'fail'), { id: 'fail' });
  assert.deepEqual(await cache.load(b, 'one'), { id: 'one', profile: 'b' });
  assert.equal(calls, 5);
});

test('null catalog is not cached', async () => {
  let calls = 0;
  const cache = createCommandCatalogCache();
  const runtime = { commands: { catalog: async () => (++calls === 1 ? null : { pairs: [] }) } };
  assert.equal(await cache.load(runtime), null);
  assert.deepEqual(await cache.load(runtime), { pairs: [] });
});


const catalog = {
  pairs: [['/outline', 'Draft an outline']],
  categories: [
    { name: 'Plugin commands', pairs: [['/clip', 'Clip a page']] },
    { name: 'User commands', pairs: [['/shadow', 'Custom binding']] },
  ],
  skills: { '/outline': {}, '/shadow': {}, '/clip': {} },
};

test('picker prioritizes extensions, preserves typed local commands and excludes shadowed skills', () => {
  const names = status.curateCommandPalette(catalog).map(row => row.name);
  assert.deepEqual(names, ['skills', 'plugins', 'mcp', 'clip', 'outline']);
  assert.equal(status.curateCommandPalette(catalog, 'tit')[0].name, 'title');
  assert.equal(status.parseChatInput('/shadow', catalog).kind, 'unknown');
  assert.equal(status.parseChatInput('/outline', null).kind, 'unknown');
  assert.deepEqual(status.parseChatInput('/OUTLINE a\nb', catalog), { kind: 'extension', name: 'outline', arg: 'a\nb' });
  const many = { skills: Object.fromEntries(Array.from({ length: 150 }, (_, i) => [`/s-${i}`, {}])) };
  assert.equal(status.curateCommandPalette(many, 's-149')[0].name, 's-149');
});

import { runExtensionCommand } from './extensionCommands.js';

function run(name, arg, commands, extra = {}) {
  return runExtensionCommand({ catalog, sessionId: 'live-2', current: () => true, commands, name, arg, ...extra });
}

test('plugin output is local and a skill supplies one model prompt', async () => {
  const calls = [];
  const commands = { dispatch: async params => {
    calls.push(params);
    return params.name === 'clip' ? { type: 'plugin', output: 'Clipped.' } : { type: 'skill', message: 'expanded instruction' };
  } };
  assert.deepEqual(await run('clip', 'abc', commands), { notice: 'Clipped.' });
  assert.deepEqual(await run('outline', 'a\nb', commands), { prompt: 'expanded instruction' });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], { sessionId: 'live-2', name: 'outline', arg: 'a\nb' });
  await assert.rejects(run('outline', '', commands, { current: () => false }));
  await assert.rejects(run('shadow', '', commands));
  assert.equal(calls.length, 2);
  await assert.rejects(run('outline', '', { dispatch: async () => ({ type: 'alias', target: '/model' }) }));
  assert.match((await run('skills', 'draft', {})).notice, /outline/);
  assert.match((await run('plugins', '', {})).notice, /clip/);
});

test('MCP status, discovery, and model-mediated requests use the scoped configured server', async () => {
  const probes = [];
  const commands = {
    mcpStatus: async () => ({ servers: [{ name: 'notes', status: 'connected', tools: 3 }, { name: 'off', disabled: true }] }),
    mcpTools: async name => { probes.push(name); return { ok: true, tools: [{ name: 'find', description: 'Search notes' }] }; },
  };
  assert.match((await run('mcp', '', commands)).notice, /notes — connected · 3 tools/);
  assert.deepEqual(await run('mcp', 'tools notes', commands), { notice: 'find — Search notes' });
  assert.match((await run('mcp', 'use notes find item\nwith details', commands)).prompt, /find item\nwith details/);
  for (const arg of ['use notes', 'tools missing', 'tools off', 'unknown', 'tools notes extra']) await assert.rejects(run('mcp', arg, commands));
  await assert.rejects(run('mcp', 'tools notes', commands, { current: () => false }));
  assert.deepEqual(probes, ['notes']);
});
