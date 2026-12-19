import test from 'node:test';
import assert from 'node:assert/strict';
import { chatReducer, createInitialChatState } from './chatReducer.js';
import { finishAcknowledgedTurn, submitTurn } from './submitTurn.js';
import { restoreSubmissionFiles } from './submissionOwnership.js';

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
  await assert.rejects(submitTurn({ dispatch, id: 'p1', text: 'no', attachments: [], submit: async () => { const error = new Error('refused'); error.definiteRejection = true; throw error; } }), /refused/);
  assert.equal(state.messages.length, 0);
  assert.equal(state.running, false);
});

test('acknowledged image is not restored when draft cleanup or sidebar refresh fails', async () => {
  for (const failure of ['draft', 'refresh']) {
    const image = { name: 'screen.png', type: 'image/png' };
    let staged = [];
    let refreshCalls = 0;
    try {
      await submitTurn({ dispatch() {}, id: 'p1', text: '', attachments: [image], submit: async () => {} });
      await finishAcknowledgedTurn({
        clearDraft() { if (failure === 'draft') throw new Error('draft failed'); },
        async refreshSessions() { refreshCalls++; if (failure === 'refresh') throw new Error('refresh failed'); },
      });
    } catch (error) {
      staged = restoreSubmissionFiles(error, [image], staged).files;
    }
    assert.deepEqual(staged, []);
    assert.equal(refreshCalls, 1);
  }
});

test('stream evidence survives a failed acknowledgement and prevents attachment restoration', async () => {
  let state = createInitialChatState();
  const dispatch = (action) => { state = chatReducer(state, action); };
  let evidence = false;
  let failure;
  try {
    await submitTurn({ dispatch, id: 'p1', text: 'hello', attachments: [], hasEvidence: () => evidence, submit: async () => {
      evidence = true;
      dispatch({ type: 'event', payload: { type: 'message.start' } });
      dispatch({ type: 'event', payload: { type: 'message.delta', payload: { text: 'answer' } } });
      const error = new Error('rejected'); error.definiteRejection = true; throw error;
    } });
  } catch (error) { failure = error; }
  assert.equal(failure.code, 'HERMES_SUBMISSION_UNKNOWN');
  assert.deepEqual(state.messages.map(row => row.role), ['user', 'assistant']);
  assert.equal(state.messages[1].content, 'answer');
  assert.equal(state.messages[1].streaming, false);
  assert.equal(state.running, false);
  assert.deepEqual(restoreSubmissionFiles(failure, [{ name: 'screen.png' }], []).files, []);
  const after = chatReducer(state, { type: 'user.refused', payload: { id: 'p1' } });
  assert.strictEqual(after, state);
});

test('unclassified acknowledgement failure retains the submitted turn', async () => {
  let state = createInitialChatState();
  await assert.rejects(submitTurn({ dispatch: action => { state = chatReducer(state, action); }, id: 'p', text: 'hello', attachments: [], submit: async () => { throw Error('timeout'); } }), { code: 'HERMES_SUBMISSION_UNKNOWN' });
  assert.equal(state.messages.length, 1);
  assert.equal(state.running, false);
});

test('gateway image validation failures are definite pre-turn rejections', async () => {
  for (const code of [4017, 4018]) {
    let state = createInitialChatState();
    let failure;
    try {
      await submitTurn({ dispatch: action => { state = chatReducer(state, action); }, id: 'p', text: 'draft', attachments: [{ name: 'screen.png' }], imageSubmission: true, submit: async () => { throw Object.assign(new Error('invalid image'), { code }); } });
    } catch (error) { failure = error; }
    assert.equal(failure.code, code);
    assert.equal(state.running, false);
    assert.equal(state.messages.length, 0);
    assert.equal(restoreSubmissionFiles(failure, [{ name: 'screen.png' }], []).files.length, 1);
  }
});

test('tool completion before failed acknowledgement is evidence of a turn', async () => {
  const { isSubmissionEvidence } = await import('./submitTurn.js');
  for (const rejected of [true, false]) {
    let state = createInitialChatState();
    let observed = false;
    let failure;
    try {
      await submitTurn({ dispatch: action => { state = chatReducer(state, action); }, id: 'p', text: 'draft', attachments: [{ name: 'screen.png' }], hasEvidence: () => observed, submit: async () => {
        const event = { type: 'tool.complete', payload: { tool_call_id: 'tool-1', name: 'example' } };
        observed = isSubmissionEvidence(event);
        state = chatReducer(state, { type: 'event', payload: event });
        throw Object.assign(new Error('failed'), { definiteRejection: rejected });
      } });
    } catch (error) { failure = error; }
    assert.equal(failure.code, 'HERMES_SUBMISSION_UNKNOWN');
    assert.equal(state.messages.length, 1);
    assert.equal(state.tools.length, 1);
    assert.deepEqual(restoreSubmissionFiles(failure, [{ name: 'screen.png' }], []).files, []);
  }
});

test('image validation codes on other submissions remain uncertain', async () => {
  await assert.rejects(submitTurn({ dispatch() {}, id: 'p', text: 'draft', attachments: [], submit: async () => { throw Object.assign(new Error('unknown'), { code: 4017 }); } }), { code: 'HERMES_SUBMISSION_UNKNOWN' });
});

test('image pre-turn codes reject while the same codes on text remain uncertain', async () => {
  for (const code of [4009, 4121, 5027, 4017, 4018]) {
    for (const imageSubmission of [true, false]) {
      let state = createInitialChatState();
      let failure;
      try { await submitTurn({ dispatch: a => { state = chatReducer(state, a); }, id: 'p', text: 'draft', attachments: [], imageSubmission, submit: async () => { throw Object.assign(Error('refused'), { code }); } }); } catch (error) { failure = error; }
      assert.equal(failure.code, imageSubmission ? code : 'HERMES_SUBMISSION_UNKNOWN');
      assert.equal(state.messages.length, imageSubmission ? 0 : 1);
      assert.equal(state.running, false);
    }
  }
});

test('late known tool completion is fenced from the new submission and rejection', async () => {
  const { isSubmissionEvidence } = await import('./submitTurn.js');
  let state = createInitialChatState();
  const dispatch = a => { state = chatReducer(state, a); };
  dispatch({ type: 'user.message', payload: { id: 'old', text: 'old', turnId: 'old-turn' } });
  dispatch({ type: 'event', payload: { type: 'tool.start', payload: { tool_id: 'old-tool' } } });
  dispatch({ type: 'event', payload: { type: 'message.complete' } });
  const oldTools = new Set(state.tools.map(t => t.tool_id));
  let observed = false;
  await assert.rejects(submitTurn({ dispatch, id: 'new', text: 'new', attachments: [], imageSubmission: true, hasEvidence: () => observed, submit: async () => {
    const event = { type: 'tool.complete', payload: { tool_call_id: 'old-tool' } };
    observed = isSubmissionEvidence(event, { previousToolIds: oldTools });
    dispatch({ type: 'event', payload: event });
    throw Object.assign(Error('invalid'), { code: 4017 });
  } }), { code: 4017 });
  assert.equal(state.tools[0].turn_id, 'old-turn');
  assert.equal(state.messages.some(m => m.id === 'new'), false);
  assert.equal(state.running, false);
});

test('current interim and tool evidence survive lost acknowledgement without a stuck run', async () => {
  let state = createInitialChatState();
  let observed = false;
  const { isSubmissionEvidence } = await import('./submitTurn.js');
  const dispatch = a => { state = chatReducer(state, a); };
  await assert.rejects(submitTurn({ dispatch, id: 'p', text: 'draft', attachments: [], hasEvidence: () => observed, submit: async () => {
    for (const event of [{ type: 'tool.complete', payload: { tool_id: 'new-tool' } }, { type: 'message.interim', payload: { text: 'answer' } }]) {
      observed ||= isSubmissionEvidence(event, { previousToolIds: new Set() });
      dispatch({ type: 'event', payload: event });
    }
    throw Error('lost');
  } }), { code: 'HERMES_SUBMISSION_UNKNOWN' });
  assert.deepEqual(state.messages.map(m => m.role), ['user', 'assistant']);
  assert.equal(state.messages[1].content, 'answer');
  assert.equal(state.tools.length, 1);
  assert.equal(state.running, false);
});
