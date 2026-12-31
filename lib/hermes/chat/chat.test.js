import test from 'node:test';
import assert from 'node:assert/strict';
import { createInitialChatState } from '../chatReducer.js';
import { createChat } from './chat.js';
import { createFakeHermes } from './fixtures/gateway.js';

const HISTORY = [{ id: 1, role: 'user', content: 'q1' }, { id: 2, role: 'assistant', content: 'a1' }];
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const settle = async () => { for (let i = 0; i < 12; i++) await tick(); };
const said = chat => chat.getSnapshot().state.messages.filter(row => row.content && row.role !== 'tool').map(row => row.content);
const held = () => { let release; const promise = new Promise(resolve => { release = resolve; }); return { promise, release }; };

function memoryCopies(initial) {
  const saved = new Map(initial ? [['chat', initial]] : []);
  return { saved, peek: () => null, read: async (_profile, id) => saved.get(id) || null,
    save: async (_profile, id, copy) => { saved.set(id, copy); }, remove: async (_profile, id) => { saved.delete(id); } };
}
function device(hermes, options = {}) {
  const client = hermes.client();
  if (options.offline) client.connectionState = 'closed';
  const copies = options.copies || memoryCopies();
  const events = [];
  client.chat = createChat({ id: 'chat', runtime: client, copies, side: { ...createInitialChatState(), connectionState: 'open' },
    onDenied: () => events.push('denied'), onMissing: () => events.push('missing'), ...options });
  return Object.assign(client, { copies, events });
}
async function opened(hermes, options) {
  const client = device(hermes, options);
  await client.chat.sync();
  await settle();
  return client;
}
const ask = (chat, text) => chat.send({ text, input: text, submit: live => chat.runtime.prompt.submit(live, text) });

test('a saved copy is shown before Hermes answers, then replaced once', async () => {
  const hermes = createFakeHermes({ rows: [...HISTORY, { id: 3, role: 'user', content: 'q2' }, { id: 4, role: 'assistant', content: 'a2' }] });
  const gate = held();
  hermes.hold = { getMessages: gate.promise, resume: gate.promise };
  const client = device(hermes, { copies: memoryCopies({ rows: HISTORY, title: 'Saved', hasMore: false }) });
  void client.chat.sync();
  await settle();
  assert.deepEqual(said(client.chat), ['q1', 'a1']);
  assert.equal(client.chat.getSnapshot().ready, false);
  gate.release();
  await settle();
  assert.deepEqual(said(client.chat), ['q1', 'a1', 'q2', 'a2']);
  assert.equal(client.chat.getSnapshot().ready, true);
  assert.equal(client.copies.saved.get('chat').rows.length, 4);
});

test('without a copy, a light preview is shown until the full rows arrive', async () => {
  const hermes = createFakeHermes({ rows: [...HISTORY, { id: 3, role: 'user', content: 'q2' },
    { id: 4, role: 'assistant', content: '', tool_calls: [{ id: 't1' }] }, { id: 5, role: 'tool', tool_call_id: 't1', tool_name: 'terminal', content: 'x'.repeat(5000) },
    { id: 6, role: 'assistant', content: 'a2' }] });
  const gate = held();
  hermes.hold = { getMessages: gate.promise };
  const client = device(hermes);
  void client.chat.sync();
  await settle();
  const output = () => client.chat.getSnapshot().state.tools[0].result.length;
  assert.deepEqual(said(client.chat), ['q1', 'a1', 'q2', 'a2']);
  assert.equal(client.chat.getSnapshot().ready, false);
  assert.ok(output() < 1000);
  gate.release();
  await settle();
  assert.equal(client.chat.getSnapshot().ready, true);
  assert.equal(output(), 5000);
  assert.equal(client.copies.saved.get('chat').rows[4].content.length, 5000);
  assert.equal(hermes.calls.filter(([name]) => name === 'getMessages').length, 1);
});

test('a saved copy that never loads does not hold up the chat', async () => {
  const hermes = createFakeHermes({ rows: HISTORY });
  const client = device(hermes, { copies: { ...memoryCopies(), read: () => new Promise(() => {}) } });
  await client.chat.sync();
  assert.equal(client.chat.getSnapshot().ready, true);
  assert.deepEqual(said(client.chat), ['q1', 'a1']);
});

test('older rows are read once, without reading the latest again', async () => {
  const rows = Array.from({ length: 90 }, (_, i) => ({ id: i + 1, role: i % 2 ? 'assistant' : 'user', content: `m${i + 1}` }));
  const hermes = createFakeHermes({ rows });
  const { chat, copies } = await opened(hermes);
  assert.deepEqual(said(chat), rows.map(row => row.content));
  assert.deepEqual(hermes.calls.filter(([name]) => name === 'getMessages').map(([, , { limit, offset = 0 }]) => [limit, offset]), [[32, 0], [469, 31]]);
  assert.deepEqual([copies.saved.get('chat').rows.length, copies.saved.get('chat').hasMore], [90, false]);
  await ask(chat, 'q');
  hermes.write('a');
  hermes.finish();
  await settle();
  assert.equal(said(chat).length, 92);
  assert.equal(hermes.calls.filter(([name]) => name === 'getMessages').length, 3, 'one short read when a turn ends');
});

test('opening an idle chat reads its rows once', async () => {
  const hermes = createFakeHermes({ rows: HISTORY });
  await opened(hermes);
  assert.deepEqual(hermes.calls.map(([name]) => name).sort(), ['eventsSince', 'get', 'getLatestMessages', 'getMessages', 'resume']);
});

test('a sent message, its tools and its answer end up as the saved rows, once each', async () => {
  const hermes = createFakeHermes({ rows: HISTORY });
  const { chat } = await opened(hermes);
  await ask(chat, 'q2');
  assert.equal(chat.getSnapshot().state.running, true);
  const key = chat.getSnapshot().state.messages.find(row => row.content === 'q2').id;
  hermes.write('looking');
  hermes.tool('tool-1', 'found');
  hermes.write('done');
  assert.deepEqual(said(chat), ['q1', 'a1', 'q2', 'looking', 'done']);
  hermes.finish();
  await settle();
  const { state } = chat.getSnapshot();
  assert.deepEqual(said(chat), ['q1', 'a1', 'q2', 'looking', 'done']);
  assert.equal(state.running, false);
  assert.equal(state.messages.find(row => row.content === 'q2').id, key);
  assert.deepEqual(state.tools.map(tool => tool.status), ['complete']);
  assert.ok(state.messages.every(row => !row.provisional));
});

test('a connection lost mid-answer loses and doubles nothing', async () => {
  const hermes = createFakeHermes({ rows: HISTORY });
  const client = await opened(hermes);
  await ask(client.chat, 'q2');
  hermes.write('one ');
  client.drop();
  hermes.write('two ');
  assert.deepEqual(said(client.chat).at(-1), 'one ');
  const back = client.reconnect();
  hermes.write('three ');
  await back;
  await settle();
  hermes.write('four');
  assert.deepEqual(said(client.chat), ['q1', 'a1', 'q2', 'one two three four']);
  hermes.finish();
  await settle();
  assert.deepEqual(said(client.chat), ['q1', 'a1', 'q2', 'one two three four']);
});

test('text that arrives while missed events are on their way is added after them', async () => {
  const hermes = createFakeHermes({ rows: HISTORY });
  const client = await opened(hermes);
  await ask(client.chat, 'q2');
  hermes.write('one ');
  client.drop();
  hermes.write('two ');
  const gate = held();
  hermes.slow.eventsSince = gate.promise;
  hermes.calls = [];
  const back = client.reconnect();
  await settle();
  hermes.write('three');
  gate.release();
  await back;
  await settle();
  assert.equal(said(client.chat).at(-1), 'one two three');
  assert.equal(hermes.calls.filter(([name]) => name === 'eventsSince').length, 1, 'without having to start over');
});

test('a turn that ends between reading the rows and connecting is not missed', async () => {
  const hermes = createFakeHermes({ rows: HISTORY });
  const gate = held();
  hermes.hold.resume = gate.promise;
  const client = device(hermes);
  void client.chat.sync();
  await settle();
  hermes.begin('q2');
  hermes.write('quick');
  hermes.finish();
  gate.release();
  await settle();
  assert.deepEqual(said(client.chat), ['q1', 'a1', 'q2', 'quick']);
});

test('a request stuck on the old network does not hold up the reconnect', async () => {
  const hermes = createFakeHermes({ rows: HISTORY });
  const client = device(hermes);
  hermes.hold = { getMessages: held().promise, resume: held().promise };
  void client.chat.sync();
  await settle();
  client.drop();
  hermes.hold = {};
  await client.reconnect();
  assert.deepEqual(said(client.chat), ['q1', 'a1']);
  assert.equal(client.chat.getSnapshot().ready, true);
});

test('two devices show the same turn, whoever asked', async () => {
  const hermes = createFakeHermes({ rows: HISTORY });
  const phone = await opened(hermes);
  const desk = await opened(hermes);
  await ask(phone.chat, 'q2');
  await settle();
  hermes.write('hello');
  await settle();
  assert.deepEqual(said(desk.chat), ['q1', 'a1', 'q2', 'hello']);
  assert.deepEqual(said(phone.chat), said(desk.chat));
  hermes.finish();
  await settle();
  assert.deepEqual(said(desk.chat), ['q1', 'a1', 'q2', 'hello']);
  assert.deepEqual(said(phone.chat), said(desk.chat));
});

test('a page opened mid-turn shows the turn so far and follows it', async () => {
  const hermes = createFakeHermes({ rows: HISTORY });
  hermes.begin('q2');
  hermes.write('looking');
  hermes.tool('tool-1', 'found');
  hermes.write('nearly ');
  const { chat } = await opened(hermes);
  assert.deepEqual(said(chat), ['q1', 'a1', 'q2', 'looking', 'nearly ']);
  assert.equal(chat.getSnapshot().state.running, true);
  hermes.write('done');
  hermes.finish();
  await settle();
  assert.deepEqual(said(chat), ['q1', 'a1', 'q2', 'looking', 'nearly done']);
});

test('an answer longer than the event log is still complete after reopening', async () => {
  for (const log of [true, false]) {
    const hermes = createFakeHermes({ rows: HISTORY, logSize: 20, log });
    hermes.begin('q2');
    for (let i = 0; i < 60; i++) hermes.write(`w${i} `);
    const { chat } = await opened(hermes);
    const words = count => Array.from({ length: count }, (_, i) => `w${i} `).join('');
    assert.equal(said(chat).at(-1), words(60), `event log: ${log}`);
    hermes.write('w60 ');
    assert.equal(said(chat).at(-1), words(61));
    hermes.finish();
    await settle();
    assert.deepEqual(said(chat), ['q1', 'a1', 'q2', words(61)]);
  }
});

test('a reconnect after more events than the log holds rebuilds the answer', async () => {
  const hermes = createFakeHermes({ rows: HISTORY, logSize: 20 });
  const client = await opened(hermes);
  await ask(client.chat, 'q2');
  hermes.write('start ');
  client.drop();
  for (let i = 0; i < 60; i++) hermes.write(`w${i} `);
  hermes.calls = [];
  const seen = new Set();
  client.chat.subscribe(() => seen.add(said(client.chat).at(-1).startsWith('start ')));
  hermes.slow = { get eventsSince() { return new Promise(resolve => setTimeout(resolve, 5)); } };
  // Usage, model and prompt updates redraw the chat in the meantime.
  const redraw = setInterval(() => client.chat.dispatch({ type: 'usage.set', payload: {} }), 1);
  await client.reconnect();
  clearInterval(redraw);
  await settle();
  assert.deepEqual([...seen], [true], 'the answer never leaves the screen');
  assert.equal(hermes.calls.filter(([name]) => name === 'eventsSince').length, 2);
  assert.deepEqual(said(client.chat), ['q1', 'a1', 'q2', `start ${Array.from({ length: 60 }, (_, i) => `w${i} `).join('')}`]);
});

test('coming back after Hermes dropped the live session shows what was finished meanwhile', async () => {
  const hermes = createFakeHermes({ rows: HISTORY });
  const client = await opened(hermes);
  await ask(client.chat, 'q2');
  hermes.write('part');
  client.drop();
  hermes.write(' and the rest');
  hermes.finish();
  hermes.renew();
  await client.reconnect();
  await settle();
  const { state } = client.chat.getSnapshot();
  assert.deepEqual(said(client.chat), ['q1', 'a1', 'q2', 'part and the rest']);
  assert.equal(state.running, false);
  assert.notEqual(state.lastTurnOutcome, 'interrupted');
  await ask(client.chat, 'q3');
  hermes.write('works');
  assert.deepEqual(said(client.chat).slice(-2), ['q3', 'works']);
});

test('a gateway restart mid-answer keeps what was written, marked as interrupted', async () => {
  const hermes = createFakeHermes({ rows: HISTORY });
  const client = await opened(hermes);
  await ask(client.chat, 'q2');
  hermes.write('part');
  client.drop();
  hermes.renew({ epoch: 'epoch-2' });
  await client.reconnect();
  await settle();
  const { state } = client.chat.getSnapshot();
  assert.deepEqual(said(client.chat), ['q1', 'a1', 'q2', 'part']);
  assert.equal(state.messages.at(-1).interrupted, true);
  assert.equal(state.running, false);
  assert.equal(state.lastTurnOutcome, 'interrupted');
});

test('a send whose reply was lost is settled from the saved rows', async () => {
  const hermes = createFakeHermes({ rows: HISTORY });
  const client = await opened(hermes);
  const gate = held();
  hermes.hold.submit = gate.promise;
  const sending = client.chat.send({ text: 'q2', input: 'q2', submit: async live => {
    const reply = client.prompt.submit(live, 'q2');
    gate.release();
    await reply;
    client.drop();
    throw new Error('WebSocket closed');
  } });
  assert.equal((await sending).uncertain, true);
  hermes.write('answer');
  await client.reconnect();
  await settle();
  assert.deepEqual(said(client.chat), ['q1', 'a1', 'q2', 'answer']);
  assert.ok(client.chat.getSnapshot().state.messages.every(row => !row.uncertainSubmission));
});

test('a refused message is taken back; an unknown result keeps it, marked', async () => {
  const hermes = createFakeHermes({ rows: HISTORY });
  const { chat } = await opened(hermes);
  hermes.fail.submit = Object.assign(new Error('bad'), { code: 4002 });
  await assert.rejects(ask(chat, 'q2'), /bad/);
  assert.deepEqual(said(chat), ['q1', 'a1']);
  hermes.fail.submit = new Error('timed out');
  assert.equal((await ask(chat, 'q2')).uncertain, true);
  await settle();
  assert.equal(chat.getSnapshot().state.messages.at(-1).uncertainSubmission, true);
  assert.equal(chat.getSnapshot().state.running, false);
});

test('denied access is reported from any read and stops there', async () => {
  const hermes = createFakeHermes({ rows: HISTORY });
  hermes.denied = true;
  const client = await opened(hermes);
  assert.ok(client.events.includes('denied'));
  assert.equal(client.chat.getSnapshot().ready, false);
});

test('a remembered chat that was deleted is never resumed', async () => {
  const hermes = createFakeHermes({ rows: HISTORY });
  hermes.fail.get = new Error('404: Not found');
  const client = await opened(hermes, { remembered: true });
  assert.deepEqual(client.events, ['missing']);
  assert.ok(!hermes.calls.some(([name]) => name === 'resume'));
});

test('a different chat in the reply is refused and not retried', async () => {
  const hermes = createFakeHermes({ rows: HISTORY });
  const client = hermes.client();
  client.sessions.resume = async () => ({ session_id: 'live-9', session_key: 'other', resumed: 'other', running: false });
  const chat = client.chat = createChat({ id: 'chat', runtime: client, copies: memoryCopies(), side: createInitialChatState() });
  await chat.sync();
  assert.match(chat.getSnapshot().problem, /could not be verified/);
  assert.equal(chat.getSnapshot().ready, false);
  chat.dispose();
});

test('an edit replaces the chat from that message on', async () => {
  const hermes = createFakeHermes({ rows: [...HISTORY, { id: 3, role: 'user', content: 'q2' }, { id: 4, role: 'assistant', content: 'a2' }] });
  const { chat } = await opened(hermes);
  assert.equal(await chat.rewind(3, 'q2 edited'), '');
  hermes.write('better');
  await settle();
  assert.deepEqual(said(chat), ['q1', 'a1', 'q2 edited', 'better']);
  hermes.finish();
  await settle();
  assert.deepEqual(said(chat), ['q1', 'a1', 'q2 edited', 'better']);
});

test('an edit changes nothing when another device has added to the chat', async () => {
  const hermes = createFakeHermes({ rows: HISTORY });
  const { chat } = await opened(hermes);
  hermes.save({ role: 'user', content: 'from elsewhere' });
  assert.match(await chat.rewind(1, 'changed'), /out of date/);
  assert.ok(!hermes.calls.some(([name]) => name === 'submit'));
  assert.deepEqual(said(chat), ['q1', 'a1', 'from elsewhere']);
});

const TWO_EXCHANGES = [...HISTORY, { id: 3, role: 'user', content: 'q2' }, { id: 4, role: 'assistant', content: 'a2' }];
const submitted = hermes => hermes.calls.filter(([name]) => name === 'submit');

test('a gateway that was not checked is never asked to replace history', async () => {
  const hermes = createFakeHermes({ rows: TWO_EXCHANGES });
  const client = await opened(hermes);
  const { chat } = client;
  client.historyRewrite = false;
  await assert.rejects(chat.rewind(3, 'changed'), /not enabled/);
  await assert.rejects(chat.rewind(3), /not enabled/);
  assert.equal(submitted(hermes).length, 0);
});

test('an edit is refused when compression has carried the chat on elsewhere', async () => {
  const hermes = createFakeHermes({ rows: TWO_EXCHANGES });
  const client = await opened(hermes);
  const { chat } = client;
  // Another device continued in a new compression segment.
  client.sessions.getLatestDescendant = async id => ({ session_id: id === 'chat' ? 'chat-2' : id });
  client.sessions.resume = async () => ({ session_id: 'live-2', session_key: 'chat-2', resumed: 'chat-2', running: false });
  // Hermes answers a read of the old ID under the new one.
  const read = client.sessions.getMessages;
  client.sessions.getMessages = async (id, options) => (id === 'chat'
    ? { ...await read(id, options), session_id: 'chat-2' } : read(id, options));
  assert.match(await chat.rewind(3, 'changed'), /out of date/);
  assert.equal(submitted(hermes).length, 0);
});

test('an edit is refused when a later turn has a smaller row ID', async () => {
  const hermes = createFakeHermes({ rows: TWO_EXCHANGES });
  const { chat } = await opened(hermes);
  hermes.rows.push({ id: 0.5, role: 'user', content: 'after compression' });
  assert.match(await chat.rewind(3, 'changed'), /out of date/);
  assert.equal(submitted(hermes).length, 0);
});

test('an edit is refused when the chat cannot be checked', async () => {
  const hermes = createFakeHermes({ rows: TWO_EXCHANGES });
  const client = await opened(hermes);
  const { chat } = client;
  client.sessions.getLatestDescendant = async () => { throw new Error('offline'); };
  await assert.rejects(chat.rewind(3, 'changed'), /nothing was changed/);
  assert.equal(submitted(hermes).length, 0);
});

test('a long chat keeps the rows above when a turn ends, however many it saved', async () => {
  const rows = Array.from({ length: 700 }, (_, i) => ({ id: i + 1, role: i % 2 ? 'assistant' : 'user', content: `m${i + 1}` }));
  const hermes = createFakeHermes({ rows });
  const { chat, copies } = await opened(hermes);
  assert.equal(said(chat).length, 500);
  const counts = new Set();
  chat.subscribe(() => counts.add(said(chat).length >= 500));
  await ask(chat, 'big');
  for (let i = 0; i < 80; i++) hermes.tool(`t${i}`, 'ok');
  hermes.write('end');
  hermes.finish();
  await settle();
  assert.deepEqual(said(chat).slice(-2), ['big', 'end']);
  assert.deepEqual([...counts], [true], 'the rows above never leave the screen');
  assert.equal(copies.saved.get('chat').rows.length, 500);
  assert.equal(copies.saved.get('chat').hasMore, true);
});

test('a chat that was left stops changing', async () => {
  const hermes = createFakeHermes({ rows: HISTORY });
  const { chat } = await opened(hermes);
  const before = chat.getSnapshot();
  chat.dispose();
  hermes.begin('q2');
  hermes.write('late');
  await settle();
  assert.equal(chat.getSnapshot(), before);
});

test('voice gets the saved answer to its own message only', async () => {
  const hermes = createFakeHermes({ rows: HISTORY });
  const { chat } = await opened(hermes);
  const { id } = await ask(chat, 'q2');
  assert.equal(chat.replyTo(id), null);
  hermes.write('spoken');
  assert.equal(chat.replyTo(id), null);
  hermes.finish();
  await settle();
  assert.equal(chat.replyTo(id).content, 'spoken');
  hermes.begin('next');
  hermes.finish();
  await settle();
  assert.throws(() => chat.replyTo(id), /superseded/);
});

test('a delayed history and saved copy for a disposed chat cannot affect the next chat', async () => {
  const gate = held();
  const savedGate = held();
  const a = createFakeHermes({ id: 'a', rows: [{ id: 1, role: 'user', content: 'A history' }] });
  const b = createFakeHermes({ id: 'b', rows: [{ id: 1, role: 'user', content: 'B history' }] });
  a.hold.getMessages = gate.promise;
  const writes = [];
  const copies = { peek: () => null, read: async (_profile, id) => id === 'a' ? savedGate.promise : null,
    save: async (_profile, id, copy) => writes.push([id, copy.rows]), remove: async () => {} };
  const first = device(a, { id: 'a', copies });
  void first.chat.sync();
  await settle();
  first.chat.dispose();
  const second = await opened(b, { id: 'b', copies });
  gate.release();
  savedGate.release({ rows: [{ id: 1, role: 'user', content: 'A saved' }] });
  await settle();
  assert.deepEqual(said(second.chat), ['B history']);
  assert.deepEqual(writes.map(([id]) => id), ['b']);
  second.chat.dispose();
});

test('a denied profile cannot show a late saved copy', async () => {
  const savedGate = held();
  const hermes = createFakeHermes({ rows: HISTORY });
  hermes.denied = true;
  let allowed = true;
  const copies = { ...memoryCopies(), read: () => savedGate.promise };
  const client = device(hermes, { copies, mayShowSaved: () => allowed, onDenied: () => { allowed = false; } });
  await client.chat.sync();
  savedGate.release({ rows: [{ id: 1, role: 'user', content: 'private saved row' }] });
  await settle();
  assert.equal(allowed, false);
  assert.deepEqual(said(client.chat), []);
  assert.equal(client.chat.getSnapshot().ready, false);
  client.chat.dispose();
});

test('replay retry after a restart reconciles the resume running state', async () => {
  const hermes = createFakeHermes({ rows: HISTORY });
  const client = await opened(hermes);
  await client.chat.send({ text: 'q2', input: 'q2', submit: async () => ({ status: 'streaming', user_row_id: 99 }) });
  client.drop();
  hermes.renew({ epoch: 'epoch-2' });
  const eventsSince = client.sessions.eventsSince;
  let attempts = 0;
  client.sessions.eventsSince = async (...args) => {
    if (++attempts === 1) throw Error('temporary replay failure');
    return eventsSince(...args);
  };
  await client.reconnect();
  await client.chat.sync();
  assert.equal(client.chat.getSnapshot().state.running, false);
  assert.match(client.chat.getSnapshot().notice, /outcome is unknown/);
  client.chat.dispose();
});
