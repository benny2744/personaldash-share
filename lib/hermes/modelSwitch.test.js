import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  createOverrideCandidates,
  isCreateOverrideRejection,
  mirrorRefusedSwitch,
  modelSwitchValue,
  findModelSelection,
  requestModelSwitch,
} from './modelSwitch.js';

test('modelSwitchValue joins id and provider', () => {
  assert.equal(modelSwitchValue('gpt-6-luna', 'openai-codex'), 'gpt-6-luna --provider openai-codex');
  assert.equal(modelSwitchValue('gpt-6-luna', ''), 'gpt-6-luna');
  assert.equal(modelSwitchValue('gpt-6-luna', undefined), 'gpt-6-luna');
  assert.equal(modelSwitchValue('gpt-6-luna', '  '), 'gpt-6-luna');
  assert.equal(modelSwitchValue('', 'openai-codex'), '');
  assert.equal(modelSwitchValue(undefined, undefined), '');
});

test('isCreateOverrideRejection matches the gateway catalog rejection', () => {
  const rejection = new Error(
    'Model `gpt-6-luna` is not served by provider `alibaba` (Qwen Cloud). Closest Qwen Cloud models: `qwen3.8-max`',
  );
  assert.equal(isCreateOverrideRejection(rejection), true);
  assert.equal(isCreateOverrideRejection({ message: 'NOT SERVED BY PROVIDER `x`' }), true);
  assert.equal(isCreateOverrideRejection(new Error('WebSocket closed')), false);
  assert.equal(isCreateOverrideRejection(new Error('timeout')), false);
  assert.equal(isCreateOverrideRejection(null), false);
  assert.equal(isCreateOverrideRejection(undefined), false);
});

test('mirrorRefusedSwitch treats any non-empty slash warning as not applied', () => {
  assert.equal(mirrorRefusedSwitch('session busy — Hermes is still replying.'), true);
  assert.equal(mirrorRefusedSwitch('live session sync failed: boom'), true);
  assert.equal(mirrorRefusedSwitch(''), false);
  assert.equal(mirrorRefusedSwitch('   '), false);
  assert.equal(mirrorRefusedSwitch(undefined), false);
});

test('createOverrideCandidates orders providers, dedupes, appends attribution', () => {
  assert.deepEqual(
    createOverrideCandidates({
      id: 'gpt-6-luna',
      provider: 'alibaba',
      providers: ['openai-codex', 'alibaba', 'xiaomi'],
    }),
    [
      { id: 'gpt-6-luna', provider: 'openai-codex' },
      { id: 'gpt-6-luna', provider: 'alibaba' },
      { id: 'gpt-6-luna', provider: 'xiaomi' },
    ],
  );
  // No providers list: the attributed provider alone.
  assert.deepEqual(createOverrideCandidates({ id: 'm', provider: 'p' }), [
    { id: 'm', provider: 'p' },
  ]);
  // Attributed provider missing from the list is appended last.
  assert.deepEqual(
    createOverrideCandidates({ id: 'm', provider: 'z', providers: ['a', 'b'] }),
    [
      { id: 'm', provider: 'a' },
      { id: 'm', provider: 'b' },
      { id: 'm', provider: 'z' },
    ],
  );
  assert.deepEqual(createOverrideCandidates({ id: 'm' }), []);
  assert.deepEqual(createOverrideCandidates(null), []);
  assert.deepEqual(createOverrideCandidates({ id: '  ' }), []);
});

test('selects model and provider together, and rejects ambiguous typed selections', () => {
  const groups = ['first', 'second'].map(slug => ({ slug, models: [{ id: 'example' }] }));
  assert.equal(findModelSelection(groups, 'example --provider second', 'first').provider, 'second');
  assert.equal(findModelSelection(groups, 'example', 'second').provider, 'second');
  assert.throws(() => findModelSelection(groups, 'example'), /Choose a provider/);
  assert.throws(() => findModelSelection(groups, 'example --provider missing'), /not found/);
});

function switchFixture(config, overrides = {}) {
  const calls = [];
  const notices = [];
  const runtime = { config: { set: async (...args) => {
    calls.push(args);
    return config(calls.length);
  } } };
  const run = () => requestModelSwitch({
    runtime,
    sessionId: 'session-a',
    model: { id: 'next', provider: 'right-provider' },
    current: () => true,
    confirm: async (message) => { notices.push(message); return true; },
    ...overrides,
  });
  return { calls, notices, run };
}

test('sends confirmation only for the same selected model and session', async () => {
  const fixture = switchFixture(attempt => attempt === 1
    ? { key: 'model', value: 'next', confirm_required: true, confirm_message: 'Large context warning' }
    : { key: 'model', value: 'next', deferred: true });
  assert.deepEqual(await fixture.run(), { status: 'queued', model: 'next', provider: 'right-provider', warning: null });
  assert.deepEqual(fixture.notices, ['Large context warning']);
  const first = ['session-a', 'model', 'next --provider right-provider --session'];
  assert.deepEqual(fixture.calls, [first, [...first, { confirm_expensive_model: true }]]);
});

test('declining or changing session never sends a confirmation retry', async () => {
  for (const stale of [false, true]) {
    let current = true;
    const fixture = switchFixture(() => ({ confirm_required: true }), {
      current: () => current,
      confirm: async () => { current = false; return stale; },
    });
    assert.deepEqual(await fixture.run(), { status: 'cancelled' });
    assert.equal(fixture.calls.length, 1);
  }
});

test('separates an applied model and advisory warning from malformed or still-guarded responses', async () => {
  const applied = switchFixture(() => ({ key: 'model', value: 'resolved-id', warning: 'Compression expected' }));
  assert.deepEqual(await applied.run(), { status: 'applied', model: 'resolved-id', provider: 'right-provider', warning: 'Compression expected' });
  await assert.rejects(switchFixture(() => ({ confirm_required: true })).run(), /still asking/);
  await assert.rejects(switchFixture(() => ({})).run(), /did not acknowledge/);
});

test('retries through the legacy route only when the gateway has no config setter', async () => {
  let legacyCalls = 0;
  const fixture = code => requestModelSwitch({
    runtime: {
      config: { set: async () => { throw Object.assign(new Error('RPC rejected'), { code }); } },
      commands: { exec: async () => { legacyCalls++; return { warning: 'Session busy' }; } },
    },
    sessionId: 'session-a', model: { id: 'next' }, current: () => true,
  });
  await assert.rejects(fixture(-32601), /Session busy/);
  await assert.rejects(fixture(5001), /RPC rejected/);
  assert.equal(legacyCalls, 1);
});


test('create fallback switch retains the explicit reasoning level', async () => {
  let value;
  await requestModelSwitch({ runtime: { config: { set: async (_id, _key, next) => { value = next; return { key: 'model', value: 'fixture' }; } } }, sessionId: 'live', model: { id: 'fixture', provider: 'test' }, reasoningEffort: 'high', current: () => true });
  assert.equal(value, 'fixture --provider test --session --reasoning high');
});
