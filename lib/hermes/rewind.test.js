import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chatReducer, createInitialChatState, normalizeHistoryMessages } from './chatReducer.js';
import { hasImageContent, hasUnseenTurns, isRewindRefusal, rewindActions } from './rewind.js';

const history = [
  { id: 11, role: 'user', content: 'first' }, { id: 12, role: 'assistant', content: 'one' },
  { id: 13, role: 'user', content: 'second' }, { id: 14, role: 'assistant', content: 'two' },
  { id: 15, role: 'user', content: 'third' }, { id: 16, role: 'assistant', content: 'three' },
];
const loaded = (rows = history) => chatReducer(createInitialChatState(), { type: 'history.loaded', payload: { messages: rows, storedSessionId: 's' } });
const targets = state => [...rewindActions(state.messages).edit.values()];

test('each saved message of yours can be edited, and only the latest answer regenerated', () => {
  const state = loaded();
  assert.deepEqual(targets(state).map(({ rowId, later, first }) => [rowId, later, first]), [[11, 2, true], [13, 1, false], [15, 0, false]]);
  const { regenerate } = rewindActions(state.messages);
  assert.deepEqual([regenerate.rowId, regenerate.answerId, regenerate.replay], [15, 16, 'third']);
  // No answer yet means there is nothing to regenerate.
  assert.equal(rewindActions(loaded(history.slice(0, 5)).messages).regenerate, null);
});

test('messages with pictures, no stored row or written by Hermes offer nothing', () => {
  for (const content of ['look [screenshot]', 'look\n\n[Image attached at: /tmp/a.png]', 'look @image:/tmp/a.png',
    '[The user attached an image: a.png]\n[Examine it with the vision_analyze tool using image_url: /tmp/a.png]',
    '(attached image)', [{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,eA==' } }]]) {
    assert.equal(hasImageContent(content), true, JSON.stringify(content));
    assert.equal(targets(loaded([{ id: 1, role: 'user', content }])).length, 0);
  }
  assert.equal(hasImageContent('a plain message about images'), false);
  assert.equal(targets(loaded([{ role: 'user', text: 'from a resume projection' }])).length, 0);
  // A note Hermes wrote itself is neither editable nor counted as a later exchange.
  const noted = loaded([...history, { id: 17, role: 'user', content: 'carry on', display_kind: 'auto_continue' }]);
  assert.deepEqual(targets(noted).map(target => [target.rowId, target.later]), [[11, 2], [13, 1], [15, 0]]);
});

test('a skill command keeps what was stored for replay and is not editable until it matches', () => {
  const envelope = '[IMPORTANT: The user has invoked the "work" skill. The full skill content is loaded below.]\nThe user has provided the following instruction alongside the skill invocation: fix it\n\n[Runtime note: x]';
  const state = loaded([{ id: 1, role: 'user', content: envelope }, { id: 2, role: 'assistant', content: 'done' }]);
  assert.equal(state.messages[0].content, '/work fix it');
  assert.equal(targets(state).length, 0);
  assert.equal(rewindActions(state.messages).regenerate.replay, envelope);
});

test('a message sent here can be changed once Hermes reports its row', () => {
  let state = chatReducer(loaded([]), { type: 'user.message', payload: { id: 'u1', text: 'summarise', attachments: [{ name: 'a.txt', type: 'text/plain' }] } });
  assert.equal(targets(state).length, 0);
  assert.equal(chatReducer(state, { type: 'user.persisted', payload: { id: 'u1', rowId: undefined, input: 'x' } }), state);
  state = chatReducer(state, { type: 'user.persisted', payload: { id: 'u1', rowId: 21, input: 'summarise\n\n[Attached file: a.txt]' } });
  assert.equal(state.messages[0].row_id, 21);
  // The bubble shows less than was sent, so only regenerating can replay it.
  assert.equal(targets(state).length, 0);
  state = chatReducer(state, { type: 'event', payload: { type: 'message.complete', payload: { text: 'sure' } } });
  assert.match(rewindActions(state.messages).regenerate.replay, /Attached file/);
  const image = chatReducer(loaded([]), { type: 'user.message', payload: { id: 'u2', text: 'see', attachments: [{ name: 'a.png', type: 'image/png' }] } });
  assert.equal(targets(chatReducer(image, { type: 'user.persisted', payload: { id: 'u2', rowId: 22, input: 'see' } })).length, 0);
});

test('screen history that lacks a later server turn is stale', () => {
  const rows = loaded().messages;
  assert.equal(hasUnseenTurns(history, rows, 13), false);
  assert.equal(hasUnseenTurns([...history, { id: 20, role: 'assistant', content: 'more' }], rows, 13), false);
  assert.equal(hasUnseenTurns([...history, { id: 20, role: 'user', content: 'from another device' }], rows, 13), true);
  assert.equal(hasUnseenTurns([...history, { id: 20, role: 'user', content: 'note', display_kind: 'auto_continue' }], rows, 13), false);
  assert.equal(hasUnseenTurns(history.slice(0, 2), rows, 13), true);
});

test('a later turn is found by its place, whatever its row ID', () => {
  const rows = loaded().messages;
  // Compression can give a later message a smaller ID than the target.
  assert.equal(hasUnseenTurns([...history, { id: 7, role: 'user', content: 'after compression' }], rows, 13), true);
  assert.equal(hasUnseenTurns([{ id: 40, role: 'user', content: 'summary' }, ...history], rows, 13), false);
});

test('only refusals Hermes returns before changing anything are trusted', () => {
  for (const code of [4009, 4018, 4028, 4029, -32602]) assert.equal(isRewindRefusal({ code }), true);
  for (const error of [{ code: 5008 }, new Error('Gateway disconnected'), null]) assert.equal(isRewindRefusal(error), false);
});

const commit = (state, extra = {}) => chatReducer(state, { type: 'rewind.commit', payload: {
  removeIds: [13, 14, 15, 16], keepIds: [11, 12], survivors: [11], id: 'u-new', turnId: 'turn-new', text: 'second, again', rowId: 31, ...extra,
} });

test('an accepted rewind drops the replaced exchanges and starts a turn', () => {
  const before = loaded();
  const state = commit(before);
  assert.deepEqual(state.messages.map(row => row.content), ['first', 'one', 'second, again']);
  assert.equal(state.messages.at(-1).row_id, 31);
  assert.equal(state.messages.at(-1).turn_id, state.activeTurnId);
  assert.deepEqual([state.running, state.terminalTurn, state.runStatus?.kind], [true, false, 'working']);
  assert.equal(state.messages[0].row_id, 11);
  // An ID Hermes did not confirm can no longer be used.
  assert.equal(commit(before, { survivors: [99] }).messages[0].row_id, undefined);
});

test('a reply that started streaming before the receipt stays with the new message', () => {
  let state = chatReducer(loaded(), { type: 'event', payload: { type: 'message.start', payload: {} } });
  state = chatReducer(state, { type: 'event', payload: { type: 'message.delta', payload: { text: 'new answer' } } });
  state = commit(state);
  assert.deepEqual(state.messages.map(row => row.content), ['first', 'one', 'second, again', 'new answer']);
  assert.equal(state.messages[2].turn_id, state.messages[3].turn_id);
  assert.equal(state.running, true);
  const finished = commit(chatReducer(state, { type: 'event', payload: { type: 'message.complete', payload: { status: 'complete' } } }), { removeIds: [], keepIds: state.messages.map(row => row.id), id: 'again' });
  assert.equal(finished.messages.at(-1).id, 'again');
});

test('tools of replaced turns go with them', () => {
  const rows = [...history.slice(0, 3), { id: 14, role: 'tool', content: 'ran', tool_call_id: 'call-1', tool_name: 'shell' }, { id: 17, role: 'assistant', content: 'two' }];
  const state = loaded(rows);
  assert.equal(state.tools.length, 1);
  assert.deepEqual(commit(state, { removeIds: [13, 14, 17], keepIds: [11, 12] }).tools, []);
});

test('settling before a reload keeps the rows without marking them unsaved', () => {
  let state = chatReducer(loaded(history.slice(0, 2)), { type: 'user.message', payload: { id: 'u1', text: 'live' } });
  state = chatReducer(state, { type: 'history.settle' });
  assert.equal(state.messages.some(row => row.provisional || row.local || row.uncertainSubmission), false);
  const reloaded = chatReducer(state, { type: 'history.loaded', payload: { messages: history.slice(0, 2), preserveActivity: true } });
  assert.deepEqual(reloaded.messages.map(row => row.content), ['first', 'one']);
});

test('saved rows keep stable turn IDs after normalizing', () => {
  assert.equal(normalizeHistoryMessages(history)[0].turn_id, 'turn-row-11');
});
