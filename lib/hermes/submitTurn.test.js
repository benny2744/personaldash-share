import test from 'node:test';
import assert from 'node:assert/strict';
import { chatReducer, createInitialChatState } from './chatReducer.js';
import { submitTurn } from './submitTurn.js';

test('early complete precedes acknowledgement without reversing rows or relocking', async () => {
  let state = createInitialChatState();
  const dispatch = (action) => { state = chatReducer(state, action); };
  await submitTurn({ dispatch, id: 'p1', text: 'hello', attachments: [], submit: async () => {
    dispatch({ type: 'event', payload: { type: 'message.start' } });
    dispatch({ type: 'event', payload: { type: 'message.delta', payload: { text: 'hi' } } });
    dispatch({ type: 'event', payload: { type: 'message.complete' } });
  } });
  assert.deepEqual(state.messages.map((row) => row.role), ['user', 'assistant']);
  assert.equal(state.messages[1].content, 'hi');
  assert.equal(state.running, false);
  assert.ok(state.messages.every((row) => row.provisional));
});

test('refused submission removes only its provisional row', async () => {
  let state = createInitialChatState();
  const dispatch = (action) => { state = chatReducer(state, action); };
  await assert.rejects(submitTurn({ dispatch, id: 'p1', text: 'no', attachments: [], submit: async () => { throw new Error('refused'); } }), /refused/);
  assert.equal(state.messages.length, 0);
  assert.equal(state.running, false);
});
