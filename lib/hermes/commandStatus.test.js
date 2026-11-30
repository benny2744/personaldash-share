import test from 'node:test';
import assert from 'node:assert/strict';
import { parseChatInput, selectRunStatus } from './commandStatus.js';
import './commandCatalog.test.js';
import './runStatusLifecycle.test.js';

test('slash inputs fail closed and explicit escape sends literal text', () => {
  assert.deepEqual(parseChatInput('//hello'), { kind: 'message', text: '/hello' });
  assert.deepEqual(parseChatInput('/model abc'), { kind: 'command', name: 'model', arg: 'abc' });
  assert.equal(parseChatInput('/unsafe payload').kind, 'unknown');
  assert.equal(parseChatInput('hello').kind, 'message');
  assert.deepEqual(parseChatInput('/usr/local/bin/tool'), { kind: 'message', text: '/usr/local/bin/tool' });
  assert.equal(parseChatInput('/missing argument').kind, 'unknown');
  assert.deepEqual(parseChatInput('/title first\nsecond'), { kind: 'command', name: 'title', arg: 'first\nsecond' });
});

test('invalid progress values are never displayed', () => {
  const text = selectRunStatus({ connectionState: 'open', running: true, tools: [{ status: 'running', name: 'tool', progress: NaN, total: Infinity, percent: Infinity }] }).join(' ');
  assert.doesNotMatch(text, /NaN|Infinity/);
});

test('status prioritizes connection and waiting; preserves real progress only', () => {
  assert.match(selectRunStatus({ connectionState: 'closed', running: true }).join(' '), /disconnected/i);
  assert.match(selectRunStatus({ connectionState: 'open', approval: {}, running: true }).join(' '), /approval/i);
  const text = selectRunStatus({ connectionState: 'open', running: true, tools: [{status:'running', name:'search', progress: 3, total: 8}] }).join(' ');
  assert.match(text, /3\/8/);
  assert.doesNotMatch(text, /%/);
});


test('tool progress formatting validates and bounds metadata', async () => {
  const { formatToolProgress } = await import('./commandStatus.js');
  assert.equal(formatToolProgress({ progress: 0, total: 5, message: 'x'.repeat(200) }), `0/5 — ${'x'.repeat(160)}`);
  assert.equal(formatToolProgress({ progress: -1, total: 5, percent: 0 }), '0%');
  assert.equal(formatToolProgress({ progress: 1, total: 0, percent: Infinity }), '');
});
