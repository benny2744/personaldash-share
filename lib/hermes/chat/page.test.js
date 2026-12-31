import test from 'node:test';
import assert from 'node:assert/strict';
import { createInitialChatState } from '../chatReducer.js';
import { answerApproval, answerClarify, answerSecret } from './answers.js';
import { createChat } from './chat.js';
import { createDrafts } from './drafts.js';
import { createFakeHermes } from './fixtures/gateway.js';

const HISTORY = [{ id: 1, role: 'user', content: 'q1' }, { id: 2, role: 'assistant', content: 'a1' }];
const settle = async () => { for (let i = 0; i < 12; i++) await new Promise(resolve => setTimeout(resolve, 0)); };
const noCopies = { peek: () => null, read: async () => null, save: async () => {}, remove: async () => {} };

async function open(hermes, options = {}) {
  const client = hermes.client();
  client.chat = createChat({ id: 'chat', runtime: client, copies: noCopies, side: { ...createInitialChatState(), connectionState: 'open' }, ...options });
  await client.chat.sync();
  await settle();
  return client;
}

test('a sent draft is cleared, but not one edited since', () => {
  const drafts = createDrafts();
  drafts.write('', 'a', 'hello');
  const sent = drafts.get('', 'a');
  drafts.write('', 'a', 'hello again');
  drafts.clear('', 'a', sent);
  assert.equal(drafts.get('', 'a').text, 'hello again');
  // The same words typed again are a new draft.
  drafts.write('', 'a', 'hello');
  drafts.clear('', 'a', sent);
  assert.equal(drafts.get('', 'a').text, 'hello');
  drafts.clear('', 'a', drafts.get('', 'a'));
  assert.equal(drafts.get('', 'a').text, '');
});

test('a draft follows its chat to a new ID and can still be cleared', () => {
  const drafts = createDrafts();
  drafts.write('', null, 'first message');
  const sent = drafts.get('', null);
  drafts.move('', null, 'created');
  assert.equal(drafts.get('', 'created').text, 'first message');
  assert.equal(drafts.get('', null).text, '');
  drafts.clear('', 'created', sent);
  assert.equal(drafts.get('', 'created').text, '');
  drafts.write('', 'old', 'left behind');
  drafts.write('', 'tip', 'newer');
  drafts.move('', 'old', 'tip');
  assert.equal(drafts.get('', 'tip').text, 'newer');
  assert.equal(drafts.get('work', 'tip').text, '');
});

test('one thing at a time: a chat is free again when the work ends or fails', async () => {
  const { chat } = await open(createFakeHermes({ rows: HISTORY }));
  assert.equal(chat.free, true);
  let finish;
  const work = chat.run('send', () => new Promise((_, reject) => { finish = reject; }));
  assert.equal(chat.free, false);
  assert.equal(chat.getSnapshot().doing, 'send');
  finish(new Error('refused'));
  await assert.rejects(work, /refused/);
  assert.equal(chat.free, true);
});

test('refreshing an open chat attaches again and keeps what is on screen', async () => {
  const hermes = createFakeHermes({ rows: HISTORY });
  const { chat } = await open(hermes);
  hermes.renew();
  const done = chat.refresh();
  assert.equal(chat.free, false);
  assert.equal(chat.getSnapshot().opening, false);
  assert.equal(chat.getSnapshot().state.messages.length, 2);
  await done;
  assert.equal(chat.liveId, 'live-2');
  assert.equal(chat.free, true);
});

test('a message Hermes took but lost in a restart does not leave the chat busy', async () => {
  const hermes = createFakeHermes({ rows: HISTORY });
  const client = await open(hermes);
  await client.chat.send({ text: 'q2', input: 'q2', submit: async () => ({ status: 'streaming', user_row_id: 99 }) });
  assert.equal(client.chat.getSnapshot().state.running, true);
  client.drop();
  hermes.renew({ epoch: 'epoch-2' });
  await client.reconnect();
  const { state } = client.chat.getSnapshot();
  assert.equal(state.running, false);
  assert.match(client.chat.getSnapshot().notice, /outcome is unknown/);
  assert.deepEqual(state.messages.map(row => [row.content, Boolean(row.uncertainSubmission)]), [['q1', false], ['a1', false], ['q2', true]]);
  // Sent again, it is an ordinary message.
  await client.chat.send({ text: 'q3', input: 'q3', submit: live => client.prompt.submit(live, 'q3') });
  hermes.write('a3');
  hermes.finish();
  await settle();
  assert.deepEqual(client.chat.getSnapshot().state.messages.map(row => row.content), ['q1', 'a1', 'q3', 'a3']);
});

test('an open chat that comes back as another one is handed over, not relabelled', async () => {
  const hermes = createFakeHermes({ rows: HISTORY });
  const moved = [];
  const client = await open(hermes, { onMoved: id => moved.push(id) });
  client.sessions.resume = async () => ({ session_id: 'live-other', stored_session_id: 'other', running: false });
  await client.chat.refresh();
  assert.deepEqual(moved, ['other']);
  assert.equal(client.chat.id, 'chat');
  assert.equal(client.chat.ready, false);
});

test('a chat reopened after a reload is not a switch', async () => {
  const hermes = createFakeHermes({ rows: HISTORY });
  const client = hermes.client();
  const options = { runtime: client, copies: noCopies, side: createInitialChatState(), id: 'chat' };
  const reloaded = createChat({ ...options, remembered: true }).getSnapshot();
  const switched = createChat(options).getSnapshot();
  assert.deepEqual([reloaded.restoring, reloaded.state.switching, reloaded.opening], [true, false, true]);
  assert.deepEqual([switched.restoring, switched.state.switching, switched.opening], [false, true, true]);
});

test('a new chat reports its ID before it is shown, and stays the same chat', async () => {
  const hermes = createFakeHermes();
  const seen = [];
  const client = hermes.client();
  const chat = createChat({ runtime: client, copies: noCopies, side: createInitialChatState(), onOpened: (id, from) => seen.push([id, from]) });
  const { key } = chat;
  chat.subscribe(() => { if (chat.id) assert.equal(seen.length, 1); });
  assert.equal(chat.free, true);
  assert.equal(await chat.start(async () => null), null);
  await chat.start(async () => ({ result: { session_id: 'live-1', stored_session_id: 'chat', info: {} } }));
  assert.deepEqual(seen, [['chat', null]]);
  assert.equal(chat.key, key);
  assert.equal(chat.ready, true);
});

function asked(prompt, { connected = true } = {}) {
  const sent = [];
  const answer = name => async (...args) => { sent.push([name, ...args]); return { remaining: [] }; };
  const chat = { liveId: 'live', side: prompt, done: [], dispatch: action => chat.done.push(action.type),
    runtime: { answerServerRequest: (id, result) => { sent.push([id, result]); return connected; },
      prompt: { respondApproval: answer('approval'), respondClarify: answer('clarify'), respondSecret: answer('secret') } } };
  return { chat, sent };
}

test('a live request is answered on its frame, a restored one by a call', async () => {
  const live = asked({ approval: { srq_id: 'srq-1' } });
  await answerApproval(live.chat, 'once');
  assert.deepEqual([live.sent, live.chat.done], [[['srq-1', { choice: 'once' }]], ['clear.prompt']]);
  const restored = asked({ secret: { request_id: 'r1' } });
  await answerSecret(restored.chat, 'secret', 'value');
  assert.deepEqual([restored.sent, restored.chat.done], [[['secret', 'live', 'secret', 'r1', 'value']], ['clear.prompt']]);
});

test('an answer that could not be sent keeps its card', async () => {
  const { chat } = asked({ approval: { srq_id: 'srq-1' } }, { connected: false });
  await answerApproval(chat, 'once');
  assert.deepEqual(chat.done, ['error']);
});

test('a batch of questions is sent once the last one is answered', async () => {
  const questions = [{ qid: 'a', answered: true, answer: 'yes' }, { qid: 'b' }, { qid: 'c' }];
  const first = asked({ clarify: { srq_id: 'srq-1', request_id: 'r1', batch: true, questions } });
  await answerClarify(first.chat, 'no', 'b');
  assert.deepEqual([first.sent, first.chat.done], [[], ['clarify.answer']]);
  const last = asked({ clarify: { srq_id: 'srq-1', request_id: 'r1', batch: true, questions: questions.slice(0, 2) } });
  await answerClarify(last.chat, 'no', 'b');
  assert.deepEqual([last.sent, last.chat.done], [[['srq-1', { answers: { a: 'yes', b: 'no' } }]], ['clarify.answer', 'clear.prompt']]);
  const single = asked({ clarify: { srq_id: 'srq-1', request_id: 'r1' } });
  await answerClarify(single.chat, 'no');
  assert.deepEqual([single.sent, single.chat.done], [[['srq-1', { answers: { r1: 'no' } }]], ['clear.prompt']]);
});

test('a late create from a disposed chat cannot move a later blank draft', async () => {
  const drafts = createDrafts();
  const client = createFakeHermes().client();
  let resolveCreate;
  const chat = createChat({ runtime: client, copies: noCopies, side: createInitialChatState(),
    onOpened: (id, from) => drafts.move('', from, id) });
  const creating = chat.start(() => new Promise(resolve => { resolveCreate = resolve; }));
  chat.dispose();
  drafts.write('', null, 'later draft');
  resolveCreate({ result: { session_id: 'live-1', stored_session_id: 'abandoned' } });
  assert.equal(await creating, null);
  assert.equal(drafts.get('', null).text, 'later draft');
  assert.equal(drafts.get('', 'abandoned').text, '');
});
