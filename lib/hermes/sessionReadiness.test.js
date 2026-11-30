import test from 'node:test';
import assert from 'node:assert/strict';
import { chatReducer, createInitialChatState } from './chatReducer.js';
import { createSessionTransitions } from './sessionTransitions.js';
import { createSessionWithModel } from './modelSwitch.js';
import { sessionReadinessReducer } from './sessionReadiness.js';

test('cached history renders without making a pending session editable', () => {
  let readiness = sessionReadinessReducer(null, { type: 'begin', generation: 1 });
  let chat = chatReducer(createInitialChatState(), { type: 'session.switching', payload: {} });
  chat = chatReducer(chat, { type: 'history.loaded', payload: { messages: [], title: 'Cached', fromCache: true } });
  assert.equal(chat.title, 'Cached');
  assert.equal(chat.switching, false);
  assert.equal(readiness !== null || chat.switching, true);
  readiness = sessionReadinessReducer(readiness, { type: 'finish', generation: 1 });
  assert.equal(readiness !== null || chat.switching, false);
});

test('an older completion cannot unlock a newer switch or profile', () => {
  let readiness = sessionReadinessReducer(null, { type: 'begin', generation: 1 });
  readiness = sessionReadinessReducer(readiness, { type: 'begin', generation: 2 });
  readiness = sessionReadinessReducer(readiness, { type: 'finish', generation: 1 });
  assert.equal(readiness, 2);
  readiness = sessionReadinessReducer(readiness, { type: 'reset' });
  readiness = sessionReadinessReducer(readiness, { type: 'begin', generation: 3 });
  readiness = sessionReadinessReducer(readiness, { type: 'finish', generation: 2 });
  assert.equal(readiness, 3);
  assert.equal(sessionReadinessReducer(readiness, { type: 'finish', generation: 3 }), null);
});

function transitionHarness() {
  const events = [];
  const switchingRef = { current: false };
  const transitions = createSessionTransitions({
    switchingRef,
    sessionGenRef: { current: 0 },
    getState: () => ({ storedSessionId: 'previous' }),
    dispatch: (event) => events.push(event.type),
    dispatchReadiness: (event) => events.push(event.type),
    restoreDraft: (key) => events.push(`draft ${key}`),
  });
  return { transitions, events, switchingRef };
}

test('startup reopen yields to manual navigation before or during either read', async () => {
  for (const phase of ['before', 'refresh', 'list', 'unchanged']) {
    const { transitions } = transitionHarness();
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const resumed = [];
    const pause = async (step) => {
      if (phase === step) {
        entered.resolve();
        await release.promise;
      }
    };
    transitions.resetForProfile();
    if (phase === 'before') transitions.begin();
    const run = transitions.onConnected(
      () => pause('refresh'),
      async () => { await pause('list'); return { sessions: [{ id: 'recent' }] }; },
      (id) => resumed.push(id),
    );
    if (phase === 'refresh' || phase === 'list') {
      await entered.promise;
      transitions.begin();
      release.resolve();
    }
    await run;
    assert.deepEqual(resumed, phase === 'unchanged' ? ['recent'] : [], phase);
  }
});

test('only the owning switch can bind, restore a draft or unlock the composer', () => {
  const { transitions, events, switchingRef } = transitionHarness();
  const old = transitions.begin();
  const current = transitions.begin();
  events.length = 0;
  old.bind({});
  old.restore('old error');
  old.finish();
  assert.deepEqual(events, []);
  assert.equal(switchingRef.current, true);
  current.restore('current error');
  current.finish();
  assert.deepEqual(events, ['session.restore', 'draft previous', 'error', 'finish']);
  assert.equal(switchingRef.current, false);
});

test('a late model rejection cannot start another provider or plain create', async () => {
  for (const providers of [['first'], ['first', 'second']]) {
    const { transitions } = transitionHarness();
    const first = transitions.begin();
    const response = Promise.withResolvers();
    const requests = [];
    const sessions = { create(options) { requests.push(options); return response.promise; } };
    const run = createSessionWithModel(sessions, { id: 'model', providers }, first.isCurrent);
    transitions.begin();
    response.reject(new Error('Model not served by provider'));
    assert.equal(await run, null);
    assert.deepEqual(requests, [{ source: 'workdash', model: 'model', provider: 'first' }]);
  }
});

test('an owned catalog rejection allows fallback but an ambiguous failure stops creation', async () => {
  const pick = { id: 'model', provider: 'first' };
  const requests = [];
  const result = await createSessionWithModel({
    async create(options) {
      requests.push(options);
      if (options.model) throw new Error('not served by provider');
      return { session_id: 'fresh' };
    },
  }, pick, () => true);
  assert.equal(requests.length, 2);
  assert.equal(result.createdWithOverride, false);
  assert.equal(result.desiredProvider, 'first');
  let attempts = 0;
  await assert.rejects(createSessionWithModel({
    async create() { attempts++; throw new Error('timeout'); },
  }, pick, () => true), /timeout/);
  assert.equal(attempts, 1);
});
