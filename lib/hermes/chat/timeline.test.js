import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createTimeline } from './timeline.js';

// Recorded from a disposable chat on the running Hermes gateway.
const load = name => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'));
const replay = load('replay');
const midTurn = load('reopen-mid-turn');

const texts = view => view.messages.filter(row => row.content && row.role !== 'tool').map(row => [row.role, row.content]);
const savedTexts = page => {
  const timeline = createTimeline();
  timeline.setRows(page.messages);
  return texts(timeline.view());
};
const feed = (timeline, events, options) => events.map(event => timeline.apply(event, options));

test('a reopened page rebuilds a turn that is using a tool, without doubling saved steps', () => {
  const { page, replay: log } = midTurn['during-tool'];
  const timeline = createTimeline();
  timeline.setRows(page.messages);
  feed(timeline, log.events, { fresh: true });
  const view = timeline.view();
  assert.equal(view.running, true);
  assert.deepEqual(texts(view).map(row => row[1]), [page.messages[0].content, "I'll run that command now."]);
  assert.deepEqual(view.tools.map(tool => [tool.name, tool.status]), [['terminal', 'running']]);
  assert.equal(new Set(view.messages.map(row => row.turn_id)).size, 1);
});

test('a reopened page follows the answer to the end and then shows exactly the saved rows', () => {
  const { page, replay: log } = midTurn['mid-answer'];
  const timeline = createTimeline();
  timeline.setRows(page.messages);
  feed(timeline, log.events, { fresh: true });
  // The page already holds the finished answer; it must not appear twice.
  assert.equal(timeline.view().messages.filter(row => row.content?.trimStart().startsWith('one\n')).length, 1);
  assert.ok(feed(timeline, midTurn.liveAfter).includes('finished'));
  assert.deepEqual(texts(timeline.view()), savedTexts(midTurn.final));
  const keys = timeline.view().messages.filter(row => row.content).map(row => row.id);
  timeline.setRows(midTurn.final.messages, timeline.finished);
  assert.equal(timeline.finished.length, 0);
  assert.deepEqual(texts(timeline.view()), savedTexts(midTurn.final));
  assert.deepEqual(timeline.view().messages.filter(row => row.content && row.role !== 'tool').map(row => row.id), keys, 'nothing remounts');
  assert.equal(timeline.view().running, false);
});

test('a dropped connection resumes from the last event with no lost or doubled text', () => {
  const { before, result } = replay.replay;
  const timeline = createTimeline();
  timeline.setRows(replay.page.messages);
  timeline.skipTo(before[0].seq - 1);
  feed(timeline, before);
  const partial = timeline.view().messages.at(-1).content;
  feed(timeline, result.events);
  feed(timeline, replay.afterReplay);
  // Hermes also sends the missed events again to a second reader.
  assert.ok(feed(timeline, result.events).every(outcome => outcome === 'duplicate'));
  const answer = timeline.view().messages.at(-1).content;
  const expected = replay.afterReplay.find(event => event.type === 'message.complete').payload.text;
  assert.ok(partial.length > 0 && answer.startsWith(partial));
  assert.equal(answer, expected);
});

test('text missing from the log is reported instead of joined over', () => {
  const events = replay.replay.result.events.filter(event => event.type === 'message.delta');
  const timeline = createTimeline();
  timeline.apply(events[0]);
  assert.equal(timeline.apply(events[3]), 'gap');
});

test('a long answer whose start has left the log is completed from the reply so far', () => {
  const { attach, page, replay: log } = midTurn['mid-answer'];
  const deltas = log.events.filter(event => event.type === 'message.delta' && event.payload.segment === 1);
  for (const drop of [1, 5, 20]) {
    const timeline = createTimeline();
    timeline.setRows(page.messages.slice(0, 3));
    feed(timeline, deltas.slice(drop), { fresh: true });
    assert.ok(timeline.view().messages.at(-1).content.startsWith('…'));
    timeline.fillStart(attach.inflight);
    const view = timeline.view();
    assert.equal(view.messages.at(-1).content, deltas.map(event => event.payload.text).join(''), `without ${drop} events`);
    // Steps finished before the log begins come from the saved rows.
    assert.ok(view.messages.some(row => row.content === "I'll run that command now."));
    assert.deepEqual(view.tools.map(tool => tool.status), ['complete']);
  }
});

test('a sent message keeps its place and key from sending to saved', () => {
  const { receipt, events } = replay.turn;
  const timeline = createTimeline();
  timeline.setSent({ id: 'local-1', turnId: 'turn-local-1', text: 'question', input: 'question', at: 'now' });
  assert.equal(timeline.view().running, true);
  const outcomes = [];
  for (const event of events) {
    outcomes.push(timeline.apply(event));
    // The receipt arrives in the middle of the first events.
    if (event.type === 'message.start') timeline.setSent({ ...timeline.sent, accepted: true, rowId: receipt.user_row_id });
    assert.equal(timeline.view().messages.filter(row => row.role === 'user').length, 1);
    assert.equal(timeline.view().messages[0].id, 'local-1');
  }
  assert.ok(outcomes.includes('finished'));
  const turnIds = timeline.view().messages.map(row => row.turn_id);
  timeline.setRows(replay.page.messages, timeline.finished);
  const saved = timeline.view();
  assert.equal(timeline.sent, null);
  assert.equal(saved.messages[0].id, 'local-1');
  assert.equal(saved.messages[0].row_id, receipt.user_row_id);
  assert.deepEqual([...new Set(saved.messages.map(row => row.turn_id))], [...new Set(turnIds)]);
  assert.equal(saved.running, false);
});

test("another device's turn shows its question once the saved rows are read", () => {
  const timeline = createTimeline();
  timeline.setRows(replay.page.messages);
  const start = replay.otherClient.find(event => event.type === 'message.start');
  timeline.skipTo(start.seq - 1);
  assert.equal(timeline.apply(start), 'started');
  const question = { id: 900001, role: 'user', content: 'from my phone' };
  const step = { id: 900002, role: 'assistant', content: 'saved early', tool_calls: [{ id: 't1' }] };
  timeline.setRows([...replay.page.messages, question, step]);
  const view = timeline.view();
  assert.deepEqual(texts(view).slice(-1), [['user', 'from my phone']]);
  assert.equal(view.messages.at(-1).streaming, true);
  assert.equal(view.messages.at(-1).turn_id, view.messages.at(-2).turn_id);
});

test('an interrupted turn with nothing saved stays on screen; one that was saved does not repeat', () => {
  const base = [{ id: 1, role: 'user', content: 'hi' }, { id: 2, role: 'assistant', content: 'hello' }];
  const run = () => {
    const timeline = createTimeline();
    timeline.setRows(base);
    timeline.apply({ type: 'message.start', seq: 1, payload: { turn_id: 't' } });
    timeline.apply({ type: 'message.delta', seq: 2, payload: { turn_id: 't', segment: 0, offset: 0, text: 'part' } });
    timeline.apply({ type: 'message.complete', seq: 3, payload: { turn_id: 't', status: 'interrupted' } });
    return timeline;
  };
  const question = { id: 3, role: 'user', content: 'go' };
  const unsaved = run();
  unsaved.setRows([...base, question], unsaved.finished);
  assert.deepEqual(texts(unsaved.view()).slice(-2), [['user', 'go'], ['assistant', 'part']]);
  assert.equal(unsaved.view().messages.at(-1).interrupted, true);
  const saved = run();
  saved.setRows([...base, question, { id: 4, role: 'assistant', content: 'part' }], saved.finished);
  assert.deepEqual(texts(saved.view()).slice(-2), [['user', 'go'], ['assistant', 'part']]);
});

const start = (seq, id) => ({ type: 'message.start', seq, payload: { turn_id: id } });
const done = (seq, id, text, rowIds) => ({ type: 'message.complete', seq,
  payload: { turn_id: id, text, persisted_turn: { complete: true, row_ids: rowIds, user_row_id: rowIds[0] } } });
const message = extra => ({ id: 'local', turnId: 'turn-local', text: 'mine', input: 'mine', at: 'now', after: 2, ...extra });

test("a message waits its turn when another device's message starts first", () => {
  const timeline = createTimeline();
  const rows = [{ id: 1, role: 'user', content: 'q1' }, { id: 2, role: 'assistant', content: 'a1' }];
  timeline.setRows(rows);
  timeline.setSent(message());
  timeline.apply(start(1, 'theirs'));
  timeline.setSent({ ...timeline.sent, accepted: true, rowId: 5 });
  timeline.apply(done(2, 'theirs', 'to them', [3, 4]));
  timeline.setRows([...rows, { id: 3, role: 'user', content: 'theirs' }, { id: 4, role: 'assistant', content: 'to them' }], timeline.finished);
  assert.deepEqual(texts(timeline.view()).slice(2).map(row => row[1]), ['theirs', 'to them', 'mine']);
  timeline.apply(start(3, 'ours'));
  timeline.apply(done(4, 'ours', 'to me', [5, 6]));
  assert.deepEqual(texts(timeline.view()).slice(2).map(row => row[1]), ['theirs', 'to them', 'mine', 'to me']);
});

test('a message whose reply was lost is matched to its saved row, or stays marked as unknown', () => {
  const rows = [{ id: 1, role: 'user', content: 'mine' }, { id: 2, role: 'assistant', content: 'a1' }];
  const arrived = createTimeline();
  arrived.setRows(rows);
  arrived.setSent(message({ uncertain: true }));
  arrived.setRows([...rows, { id: 3, role: 'user', content: 'mine' }]);
  assert.equal(arrived.sent, null);
  assert.deepEqual(texts(arrived.view()).map(row => row[1]), ['mine', 'a1', 'mine']);
  const other = createTimeline();
  other.setRows(rows);
  other.setSent(message({ uncertain: true }));
  other.setRows([...rows, { id: 3, role: 'user', content: 'from another device' }]);
  assert.deepEqual(texts(other.view()).map(row => row[1]), ['mine', 'a1', 'from another device', 'mine']);
  assert.equal(other.view().messages.at(-1).uncertainSubmission, true);
});

test('an accepted edit removes what it replaced, even when the new turn has already begun', () => {
  const timeline = createTimeline();
  timeline.setRows([{ id: 1, role: 'user', content: 'q1' }, { id: 2, role: 'assistant', content: 'a1' },
    { id: 3, role: 'user', content: 'q2' }, { id: 4, role: 'assistant', content: 'a2' }]);
  timeline.apply(start(1, 'new'));
  timeline.apply({ type: 'message.delta', seq: 2, payload: { turn_id: 'new', segment: 0, offset: 0, text: 'better' } });
  timeline.rewind(3, message({ text: 'q2 edited', accepted: true, rowId: 5 }));
  assert.deepEqual(texts(timeline.view()).map(row => row[1]), ['q1', 'a1', 'q2 edited', 'better']);
});

test('older messages re-saved under higher IDs by compression stay above the running turn', () => {
  const rows = [{ id: 50, role: 'user', content: 'old q' }, { id: 51, role: 'assistant', content: 'old a' },
    { id: 8, role: 'user', content: 'q' }, { id: 9, role: 'assistant', content: 'a' }];
  const timeline = createTimeline();
  timeline.setRows(rows);
  timeline.apply({ type: 'message.start', seq: 1, payload: { turn_id: 't' } });
  timeline.apply({ type: 'message.delta', seq: 2, payload: { turn_id: 't', segment: 0, offset: 0, text: 'now' } });
  timeline.setRows([...rows, { id: 52, role: 'user', content: 'next' }]);
  assert.deepEqual(texts(timeline.view()).map(row => row[1]), ['old q', 'old a', 'q', 'a', 'next', 'now']);
});

test('a queued turn that starts before the last one is saved keeps both in order', () => {
  const timeline = createTimeline();
  timeline.setRows([{ id: 1, role: 'user', content: 'q1' }]);
  timeline.apply({ type: 'message.start', seq: 1, payload: { turn_id: 'a' } }, { fresh: true });
  timeline.apply({ type: 'message.complete', seq: 2, payload: { turn_id: 'a', text: 'a1', persisted_turn: { complete: true, row_ids: [1, 2], user_row_id: 1 } } });
  const finished = timeline.finished;
  timeline.apply({ type: 'message.start', seq: 3, payload: { turn_id: 'b' } });
  timeline.apply({ type: 'message.delta', seq: 4, payload: { turn_id: 'b', segment: 0, offset: 0, text: 'b1' } });
  assert.deepEqual(texts(timeline.view()).map(row => row[1]), ['q1', 'a1', 'b1']);
  timeline.setRows([{ id: 1, role: 'user', content: 'q1' }, { id: 2, role: 'assistant', content: 'a1' }, { id: 3, role: 'user', content: 'q2' }], finished);
  assert.deepEqual(texts(timeline.view()).map(row => row[1]), ['q1', 'a1', 'q2', 'b1']);
});
