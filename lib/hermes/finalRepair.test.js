import test from 'node:test';
import assert from 'node:assert/strict';
import { chatReducer, createInitialChatState } from './chatReducer.js';
import { selectRunStatus } from './commandStatus.js';
import { consumeOriginDraft, restoreSubmissionFiles, supersededSubmissionError } from './submissionOwnership.js';

const event = (state, type, payload = {}) => chatReducer(state, { type: 'event', payload: { type, payload } });

test('terminal snapshot settles partial output and a new user gets a separate assistant', () => {
  let state = chatReducer(createInitialChatState(), { type: 'user.message', payload: { text: 'A' } });
  const a = state.activeTurnId;
  state = event(state, 'message.start');
  state = event(state, 'message.delta', { text: 'partial A' });
  state = event(state, 'session.info', { running: false });
  assert.equal(state.messages[1].streaming, false);
  state = chatReducer(state, { type: 'user.message', payload: { text: 'B' } });
  const b = state.activeTurnId;
  assert.notEqual(a, b);
  state = event(state, 'message.start');
  state = event(state, 'message.delta', { text: 'answer B' });
  assert.deepEqual(state.messages.map(({ role, content, turn_id, streaming }) => ({ role, content, turn_id, streaming })), [
    { role: 'user', content: 'A', turn_id: a, streaming: false },
    { role: 'assistant', content: 'partial A', turn_id: a, streaming: false },
    { role: 'user', content: 'B', turn_id: b, streaming: false },
    { role: 'assistant', content: 'answer B', turn_id: b, streaming: true },
  ]);
});

test('late completion reconciles the settled current turn after snapshot or error', () => {
  for (const terminal of ['session.info', 'error']) {
    let state = chatReducer(createInitialChatState(), { type: 'user.message', payload: { text: 'A' } });
    const turn = state.activeTurnId;
    state = event(state, 'message.delta', { text: 'partial A' });
    state = event(state, terminal, terminal === 'session.info' ? { running: false } : { message: 'failed' });
    assert.equal(state.messages[1].streaming, false, terminal);
    state = event(state, 'message.complete', { text: 'final A' });
    assert.deepEqual(state.messages.map(({ role, content, turn_id, streaming }) => ({ role, content, turn_id, streaming })), [
      { role: 'user', content: 'A', turn_id: turn, streaming: false },
      { role: 'assistant', content: 'final A', turn_id: turn, streaming: false },
    ], terminal);
  }
});

test('a new explicit user never reuses a still-streaming prior turn', () => {
  let state = chatReducer(createInitialChatState(), { type: 'user.message', payload: { text: 'A' } });
  const a = state.activeTurnId;
  state = event(state, 'message.delta', { text: 'partial A' });
  state = chatReducer(state, { type: 'user.message', payload: { text: 'B' } });
  const b = state.activeTurnId;
  state = event(state, 'message.start');
  state = event(state, 'message.delta', { text: 'answer B' });
  assert.deepEqual(state.messages.map(({ role, content, turn_id }) => ({ role, content, turn_id })), [
    { role: 'user', content: 'A', turn_id: a },
    { role: 'assistant', content: 'partial A', turn_id: a },
    { role: 'user', content: 'B', turn_id: b },
    { role: 'assistant', content: 'answer B', turn_id: b },
  ]);
});

test('acknowledged origin draft is consumed only when still owned and unchanged', () => {
  const drafts = new Map([['new', '/usr/local/bin/tool']]);
  const args = {
    key: 'new', snapshot: '/usr/local/bin/tool', revision: 1, currentRevision: 1,
    current: true, load: (key) => drafts.get(key), save: (key, value) => drafts.set(key, value),
  };
  assert.equal(consumeOriginDraft({ ...args, current: false }), false);
  assert.equal(consumeOriginDraft({ ...args, currentRevision: 2 }), false);
  drafts.set('new', 'newer draft');
  assert.equal(consumeOriginDraft(args), false);
  drafts.set('new', args.snapshot);
  assert.equal(consumeOriginDraft(args), true);
  assert.equal(drafts.get('new'), '');
});

test('superseded failure never restores files or errors into the new view', () => {
  const pending = ['file A'];
  const current = ['file B'];
  assert.deepEqual(restoreSubmissionFiles(supersededSubmissionError(), pending, current), { files: current, message: '' });
  assert.deepEqual(restoreSubmissionFiles(new Error('refused'), pending, current), { files: ['file A', 'file B'], message: 'refused' });
});

test('terminal snapshot and late tool events do not revive work', () => {
  let state = chatReducer(createInitialChatState(), { type: 'user.message', payload: { text: 'x' } });
  state = event(state, 'session.info', { running: false });
  assert.equal(state.runStatus, null);
  state = event(state, 'tool.start', { tool_id: 'late' });
  assert.equal(state.running, false);
  assert.equal(state.runStatus, null);
  state = event(state, 'tool.complete', { tool_id: 'late', result: 'done' });
  assert.equal(state.tools[0].result, 'done');
  state = event(state, 'todo.updated', { todos: ['done'] });
  assert.equal(state.runStatus, null);
  state = event(state, 'session.info', { running: true });
  assert.equal(state.runStatus.kind, 'working');
});

test('already idle snapshot prevents late tool work from starting a turn', () => {
  for (const type of ['tool.start', 'tool.progress', 'tool.generating']) {
    let state = event(createInitialChatState(), 'session.info', { running: false });
    state = event(state, type, { tool_id: 'late' });
    assert.equal(state.running, false, type);
    assert.equal(state.runStatus, null, type);
    assert.equal(state.activeTurnId, null, type);
  }
});

test('completed turns ignore late streaming chunks and tool work', () => {
  let completed = chatReducer(createInitialChatState(), { type: 'user.message', payload: { text: 'x' } });
  completed = event(completed, 'message.complete', { text: 'finished' });
  for (const type of ['message.delta', 'message.interim', 'thinking.delta', 'reasoning.delta', 'tool.start', 'tool.progress', 'tool.generating']) {
    const state = event(completed, type, { text: 'late', tool_id: 'late' });
    assert.equal(state.running, false, type);
    assert.equal(state.runStatus, null, type);
    assert.deepEqual(state.messages, completed.messages, type);
    assert.equal(state.activeTurnId, completed.activeTurnId, type);
  }
});

test('explicit new turn signals allow streaming after a terminal event', () => {
  let completed = chatReducer(createInitialChatState(), { type: 'user.message', payload: { text: 'x' } });
  completed = event(completed, 'message.complete', { text: 'finished' });
  for (const start of [
    (state) => chatReducer(state, { type: 'user.message', payload: { text: 'next' } }),
    (state) => event(state, 'message.start'),
    (state) => event(state, 'session.info', { running: true }),
  ]) {
    let state = start(completed);
    state = event(state, 'message.delta', { text: 'new stream' });
    assert.equal(state.running, true);
    assert.equal(state.runStatus.kind, 'working');
    assert.equal(state.messages.at(-1).content, 'new stream');
  }
});

test('idle history updates do not start a clock or erase compaction', () => {
  let state = { ...createInitialChatState(), connectionState: 'open' };
  state = event(state, 'tool.complete', { tool_id: 'history' });
  state = event(state, 'todo.updated', { todos: [] });
  assert.equal(state.runStatus, null);
  state = event(state, 'status.update', { kind: 'compacting' });
  state = event(state, 'tool.complete', { tool_id: 'history' });
  state = event(state, 'todo.updated', { todos: [] });
  state = event(state, 'message.complete');
  assert.equal(state.runStatus.kind, 'compacting');
  state = event(state, 'status.update', { kind: 'ready' });
  assert.equal(state.runStatus, null);
  assert.doesNotMatch(selectRunStatus({ ...state, runStatus: { kind: 'working', startedAt: 0 } }).join(' '), /Elapsed/);
});
