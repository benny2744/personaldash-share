import test from 'node:test';
import assert from 'node:assert/strict';
import { createNativeModelTiers } from './nativeModelTiers.js';

const payload = {
  model: 'qwen3.8-flash',
  provider: 'alibaba',
  providers: [
    {
      slug: 'alibaba',
      name: 'Alibaba',
      is_current: true,
      models: ['qwen3.8-flash', 'qwen3.7-flash', 'gpt-6-luna'],
    },
    {
      slug: 'openai-codex',
      name: 'Codex',
      authenticated: true,
      models: ['gpt-6-luna'],
    },
    { slug: 'deepseek', name: 'DeepSeek', models: ['k3'] },
  ],
};

const tiers = [
  { tier: 'fast', model: 'gpt-6-luna' },
  { tier: 'cheap', model: 'qwen3.7-flash' },
  { tier: 'balanced', model: 'qwen3.8-flash' },
  { tier: 'asr', model: 'not-switchable' },
];

test('decorate adds a leading Tiers group and keeps the raw catalog', () => {
  const adapter = createNativeModelTiers(tiers);
  const out = adapter.decorateModelOptions(payload);
  assert.equal(out.providers[0].slug, 'tier');
  assert.equal(out.providers[0].name, 'Tiers');
  assert.deepEqual(out.providers[0].models, [
    'tier:fast',
    'tier:cheap',
    'tier:balanced',
  ]);
  assert.equal(out.providers[0].tier_labels['tier:fast'], 'fast');
  assert.equal(out.providers[1].slug, 'alibaba');
  assert.equal(out.model, payload.model);
});

test('fast tier prefers openai-codex and resolveSelection maps the synthetic row', () => {
  const adapter = createNativeModelTiers(tiers);
  adapter.decorateModelOptions(payload);
  assert.deepEqual(
    adapter.resolveSelection({ provider: 'tier', model: 'tier:fast' }),
    {
      provider: 'openai-codex',
      model: 'gpt-6-luna',
    },
  );
  assert.equal(
    adapter.resolveSelection({ provider: 'alibaba', model: 'qwen3.8-flash' }),
    null,
  );
  assert.deepEqual(adapter.defaultModel(), {
    provider: 'openai-codex',
    model: 'gpt-6-luna',
    label: 'fast',
  });
});

test('an empty tier registry leaves the gateway payload untouched', () => {
  const adapter = createNativeModelTiers([{ tier: 'fast', model: 'missing' }]);
  assert.equal(adapter.decorateModelOptions(payload), payload);
  assert.equal(adapter.defaultModel(), null);
});
