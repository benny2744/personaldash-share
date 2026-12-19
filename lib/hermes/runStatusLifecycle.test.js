import test from 'node:test';
import assert from 'node:assert/strict';
import { chatReducer, createInitialChatState } from './chatReducer.js';
import { selectRunStatus } from './commandStatus.js';
import { selectRunActivity, selectDisplayStatus, formatRunElapsed, formatChatTitle, createTitleOwner } from './displayStatus.js';

const event = (state, type, payload = {}) => chatReducer(state, { type: 'event', payload: { type, payload } });

test('resume hydration and delayed interruption preserve newer derived state', () => {
  let s = chatReducer(createInitialChatState(), { type: 'connection', payload: 'open' });
  s = chatReducer(s, { type: 'session.bound', payload: { liveSessionId: 'one', storedSessionId: 'one', running: true } });
  s = event(s, 'message.complete', { status: 'complete' });
  const complete = s;
  s = chatReducer(s, { type: 'history.loaded', payload: { messages: [], preserveActivity: true } });
  assert.equal(s.running, false); assert.equal(s.lastTurnOutcome, 'complete');
  assert.equal(s.terminalTurn, true); assert.equal(s.runStatus, null);
  assert.deepEqual(s.taskStatusFences, complete.taskStatusFences); assert.equal(s.statusUncertain, complete.statusUncertain);
  assert.strictEqual(chatReducer(s, { type: 'mark.interrupted', payload: { onlyIfUnsettled: true } }), s);
  s = chatReducer(createInitialChatState(), { type: 'connection', payload: 'open' });
  s = chatReducer(s, { type: 'session.bound', payload: { liveSessionId: 'one', storedSessionId: 'one', running: false } });
  s = event(s, 'message.start');
  const started = s;
  s = chatReducer(s, { type: 'history.loaded', payload: { messages: [], preserveActivity: true } });
  assert.equal(s.running, true); assert.equal(s.terminalTurn, false);
  assert.deepEqual(s.runStatus, started.runStatus); assert.deepEqual(s.taskStatusFences, started.taskStatusFences);
  assert.equal(s.statusUncertain, started.statusUncertain);
  assert.strictEqual(chatReducer(s, { type: 'mark.interrupted', payload: { onlyIfUnsettled: true } }), s);
  s = chatReducer(s, { type: 'history.loaded', payload: { messages: [], fromCache: true } });
  assert.equal(s.running, false); assert.equal(s.runStatus, null); assert.equal(s.lastTurnOutcome, null);
  s = event(s, 'message.start');
  s = chatReducer(s, { type: 'history.loaded', payload: { messages: [], fresh: true } });
  assert.equal(s.running, false); assert.equal(s.runStatus, null); assert.equal(s.freshChat, 'created');
});
test('work timestamps ignore usage and clear across turns and history', () => {
  let state = chatReducer(createInitialChatState(), { type: 'connection', payload: 'open' });
  state = chatReducer(state, { type: 'user.message', payload: { text: 'one' } });
  assert.equal(state.runStatus.kind, 'working');
  const started = state.runStatus.startedAt;
  state = event(state, 'tool.start', { tool_id: 'old', name: 'search' });
  assert.ok(state.runStatus.lastProgressAt >= started);
  const progress = state.runStatus.lastProgressAt;
  state = event(state, 'session.usage', { usage: { total: 1 } });
  assert.equal(state.runStatus.lastProgressAt, progress);
  state = event(state, 'message.complete');
  assert.equal(state.runStatus, null);
  state = chatReducer(state, { type: 'user.message', payload: { text: 'two' } });
  assert.doesNotMatch(selectRunStatus(state).join(' '), /search/);
  state = chatReducer(state, { type: 'history.loaded', payload: { messages: [] } });
  assert.equal(state.runStatus, null);
  assert.equal(state.statusText, '');
});

test('compaction is active while idle, clears on ready and reports stalled time', () => {
  let state = { ...createInitialChatState(), connectionState: 'open' };
  state = event(state, 'status.update', { kind: 'compacting' });
  assert.equal(state.runStatus.kind, 'compacting');
  assert.match(selectRunStatus(state, { now: state.runStatus.lastProgressAt + 30000 }).join(' '), /No recent updates/);
  state = event(state, 'status.update', { kind: 'ready' });
  assert.equal(state.runStatus, null);
});

test('disconnect, error, and interruption clear active status', () => {
  let state = chatReducer(createInitialChatState(), { type: 'user.message', payload: { text: 'x' } });
  for (const action of [{ type: 'connection', payload: 'closed' }, { type: 'mark.interrupted' }, { type: 'event', payload: { type: 'error', payload: {} } }]) {
    assert.equal(chatReducer(state, action).runStatus, null);
  }
});

test('heartbeats and stale sessions do not refresh work; todos do', () => {
  let state = { ...createInitialChatState(), connectionState: 'open', liveSessionId: 'here' };
  state = chatReducer(state, { type: 'user.message', payload: { text: 'x' } });
  state = { ...state, runStatus: { ...state.runStatus, lastProgressAt: 1 } };
  state = event(state, 'status.update', { kind: 'heartbeat' });
  assert.equal(state.runStatus.lastProgressAt, 1);
  state = chatReducer(state, { type: 'event', payload: { type: 'tool.start', session_id: 'elsewhere', payload: {} } });
  assert.equal(state.runStatus.lastProgressAt, 1);
  state = event(state, 'todo.updated', { todos: [{ text: 'one' }] });
  assert.ok(state.runStatus.lastProgressAt > 1);
  assert.equal(state.todos.length, 1);
  state = chatReducer(state, { type: 'session.switching', payload: { previousLiveSessionId: 'here' } });
  assert.equal(state.runStatus, null);
});

test('tool status messages are bounded and invalid progress is omitted', () => {
  const text = selectRunStatus({ connectionState: 'open', running: true, tools: [{ status: 'running', name: 'tool', message: 'x'.repeat(300), progress: 3, total: 2, percent: Infinity }] }).join(' ');
  assert.doesNotMatch(text, /3\/2|Infinity|x{161}/);
});
test('terminal outcome survives clearing transient work, but idle history is not success', () => {
  let state = { ...createInitialChatState(), connectionState: 'open', liveSessionId: 'here' };
  state = chatReducer(state, { type: 'user.message', payload: { text: 'x' } });
  state = event(state, 'message.complete', { status: 'complete' });
  assert.equal(state.lastTurnOutcome, 'complete');
  state = chatReducer(state, { type: 'history.loaded', payload: { messages: [] } });
  assert.equal(state.lastTurnOutcome, null);
});


test('display follows owned lifecycle and never upgrades idle or stale events', () => {
  let s = { ...createInitialChatState(), connectionState: 'open', liveSessionId: 'one' };
  assert.equal(selectDisplayStatus(s).label, 'Unknown');
  s = chatReducer(s, { type: 'user.message', payload: { text: 'x' } });
  assert.equal(selectDisplayStatus(s).label, 'Working');
  s = { ...s, approval: { request_id: 'r' } };
  assert.equal(selectDisplayStatus(s).label, 'Approval needed');
  s = { ...s, approval: null };
  s = chatReducer(s, { type: 'event', payload: { type: 'message.complete', session_id: 'other', payload: {} } });
  assert.equal(selectDisplayStatus(s).label, 'Working');
  s = event(s, 'message.complete', { status: 'complete' });
  assert.equal(selectDisplayStatus(s).label, 'Turn complete');
  s = chatReducer(s, { type: 'connection', payload: 'closed' });
  assert.match(selectDisplayStatus(s).label, /Connection uncertain/);
  s = chatReducer(s, { type: 'connection', payload: 'open' });
  assert.match(selectDisplayStatus(s).label, /Connection uncertain/);
  s = event(s, 'session.info', { running: false });
  assert.equal(selectDisplayStatus(s).label, 'Turn complete');
  s = chatReducer(s, { type: 'session.switching', payload: { previousLiveSessionId: 'one' } });
  assert.equal(selectDisplayStatus(s).label, 'Switching session');
  s = chatReducer(s, { type: 'event', payload: { type: 'message.complete', session_id: 'one', payload: {} } });
  assert.equal(selectDisplayStatus(s).label, 'Switching session');
});

test('error and interrupted terminal outcomes cannot become success from a late completion', () => {
  for (const [action, expected] of [[{ type: 'mark.interrupted' }, 'Interrupted'], [{ type: 'event', payload: { type: 'error', payload: {} } }, 'Failed']]) {
    let s = { ...createInitialChatState(), connectionState: 'open', liveSessionId: 'one' };
    s = chatReducer(s, { type: 'user.message', payload: { text: 'x' } });
    s = chatReducer(s, action);
    s = event(s, 'message.complete');
    assert.equal(selectDisplayStatus(s).label, expected);
    s = chatReducer(s, { type: 'user.message', payload: { text: 'new' } });
    assert.equal(selectDisplayStatus(s).label, 'Working');
  }
});

test('terminal without explicit successful outcome remains unknown', () => {
  let s = { ...createInitialChatState(), connectionState: 'open', liveSessionId: 'one' };
  s = chatReducer(s, { type: 'user.message', payload: { text: 'x' } });
  s = event(s, 'message.complete');
  assert.equal(selectDisplayStatus(s).label, 'Unknown');
});


test('fresh connected chat is ready but loaded history and unverified terminal remain unknown', () => {
  let s = { ...createInitialChatState(), connectionState: 'open' };
  assert.equal(selectDisplayStatus(s).label, 'Ready');
  s = chatReducer(s, { type: 'session.bound', payload: { liveSessionId: 'fresh' } });
  s = chatReducer(s, { type: 'history.loaded', payload: { messages: [], fresh: true } });
  assert.equal(selectDisplayStatus(s).label, 'Ready');
  s = chatReducer(s, { type: 'history.loaded', payload: { messages: [] } });
  assert.equal(selectDisplayStatus(s).label, 'Unknown');
});

test('detail is bounded and title ownership does not clobber another route', () => {
  const s = { connectionState: 'open', running: true, activeTurnId: 't', tools: [{ turn_id: 't', status: 'running', name: 'x'.repeat(100), args: 'SECRET', message: 'SECRET' }] };
  const detail = selectRunActivity(s).summary;
  assert.equal(formatRunElapsed(1000, 4000), '3s');
  assert.equal(formatRunElapsed(1000, 64000), '1m 3s');
  assert.equal(detail.length, 80);
  assert.doesNotMatch(detail, /SECRET|x{81}/);
  assert.equal(selectRunActivity({ ...s, connectionState: 'closed' }).summary, '');
  const title = formatChatTitle('Working', 'a'.repeat(200));
  assert.ok(title.length < 150);
  const doc = { title: 'original' };
  const owner = createTitleOwner(doc);
  owner.update(title);
  doc.title = 'another route';
  owner.restore();
  assert.equal(doc.title, 'another route');
});


test('initial connecting then open makes only an unbound fresh chat ready', () => {
  let s = createInitialChatState();
  s = chatReducer(s, { type: 'connection', payload: 'connecting' });
  s = chatReducer(s, { type: 'connection', payload: 'open' });
  assert.equal(selectDisplayStatus(s).label, 'Ready');
  for (const binding of [{ liveSessionId: 'live' }, { storedSessionId: 'stored' }]) {
    let bound = { ...createInitialChatState(), ...binding };
    bound = chatReducer(bound, { type: 'connection', payload: 'connecting' });
    bound = chatReducer(bound, { type: 'connection', payload: 'open' });
    assert.equal(bound.statusUncertain, true);
  }
});

test('automatic reconnect retains uncertainty through bind and history until session info', () => {
  let s = createInitialChatState();
  s = chatReducer(s, { type: 'connection', payload: 'connecting' });
  s = chatReducer(s, { type: 'connection', payload: 'open' });
  s = chatReducer(s, { type: 'session.bound', payload: { liveSessionId: 'one', storedSessionId: 'one' } });
  s = chatReducer(s, { type: 'user.message', payload: { text: 'x' } });
  s = event(s, 'message.complete', { status: 'complete' });
  s = chatReducer(s, { type: 'connection', payload: 'closed' });
  s = chatReducer(s, { type: 'connection', payload: 'connecting' });
  s = chatReducer(s, { type: 'connection', payload: 'open' });
  s = chatReducer(s, { type: 'session.switching', payload: { previousLiveSessionId: 'one', reconnect: true } });
  s = chatReducer(s, { type: 'history.loaded', payload: { messages: [], fromCache: true } });
  s = chatReducer(s, { type: 'session.bound', payload: { liveSessionId: 'one', storedSessionId: 'one' } });
  assert.match(selectDisplayStatus(s).label, /Connection uncertain/);
  s = chatReducer(s, { type: 'history.loaded', payload: { messages: [], storedSessionId: 'one' } });
  assert.match(selectDisplayStatus(s).label, /Connection uncertain/);
  s = chatReducer(s, { type: 'user.message', payload: { text: 'optimistic' } });
  assert.match(selectDisplayStatus(s).label, /Connection uncertain/);
  s = event(s, 'session.info', { running: false });
  assert.equal(selectDisplayStatus(s).label, 'Unknown');
});

test('reconnect bind reports running without leaving the connection uncertain', () => {
  let s = createInitialChatState();
  s = chatReducer(s, { type: 'connection', payload: 'closed' });
  s = chatReducer(s, { type: 'connection', payload: 'open' });
  s = chatReducer(s, { type: 'session.switching', payload: { previousLiveSessionId: 'one', reconnect: true } });
  s = chatReducer(s, { type: 'session.bound', payload: { liveSessionId: 'one', storedSessionId: 'one', running: true } });
  assert.equal(s.running, true);
  assert.equal(s.statusUncertain, false);
  assert.doesNotMatch(selectDisplayStatus(s).label, /Connection uncertain/);
  s = chatReducer(createInitialChatState(), { type: 'connection', payload: 'open' });
  s = chatReducer(s, { type: 'session.switching', payload: { previousLiveSessionId: 'one', reconnect: true } });
  s = chatReducer(s, { type: 'session.bound', payload: { liveSessionId: 'one', storedSessionId: 'one', running: false } });
  assert.equal(s.running, false);
  assert.equal(s.statusUncertain, false);
});

test('manual switch does not retain prior outcome or uncertainty', () => {
  let s = { ...createInitialChatState(), connectionState: 'open', liveSessionId: 'one', lastTurnOutcome: 'complete', statusUncertain: true };
  s = chatReducer(s, { type: 'session.switching', payload: { previousLiveSessionId: 'one' } });
  s = chatReducer(s, { type: 'session.bound', payload: { liveSessionId: 'two' } });
  s = chatReducer(s, { type: 'history.loaded', payload: { messages: [] } });
  assert.equal(selectDisplayStatus(s).label, 'Unknown');
});

 test('bound running state survives post-bind hydration and newer terminal events', () => {
  let s = chatReducer(createInitialChatState(), { type: 'session.bound', payload: { liveSessionId: 'one', running: true } });
  s = chatReducer(s, { type: 'history.loaded', payload: { messages: [], preserveActivity: true } });
  assert.equal(s.running, true);
  assert.equal(s.runStatus?.kind, 'working');
  s = event(s, 'message.complete', { status: 'complete' });
  s = chatReducer(s, { type: 'history.loaded', payload: { messages: [], preserveActivity: true } });
  assert.equal(s.running, false);
  assert.equal(s.lastTurnOutcome, 'complete');
});

test('run activity exposes only bounded current tool metadata and reported progress', () => {
  const state = {
    connectionState: 'open', running: true, activeTurnId: 'here',
    tools: [
      { turn_id: 'other', status: 'running', name: 'stale' },
      { turn_id: 'here', status: 'complete', name: 'read', result: 'private', duration_s: 0 },
      { turn_id: 'here', status: 'running', name: 'lookup', progress: 0, total: 4, args: 'private', message: 'private' },
    ],
  };
  assert.equal(selectDisplayStatus(state).label, 'Using tools');
  const activity = selectRunActivity(state);
  assert.equal(activity.summary, 'lookup · 0/4 · 1 tool completed');
  assert.equal(activity.steps[0].duration, '0.0s');
  assert.doesNotMatch(JSON.stringify(activity), /stale|private/);
  state.tools[2].progress = 5;
  assert.doesNotMatch(selectRunActivity(state).summary, /5|%/);
  for (const patch of [{ switching: true }, { statusUncertain: true }, { connectionState: 'closed' }, { running: false }, { activeTurnId: null }]) {
    assert.deepEqual(selectRunActivity({ ...state, ...patch }), { summary: '', steps: [] });
  }
});

test('a recovered child remains visible without a parent turn and drops on completion', () => {
  const child = { last_tool: 'web_search', goal: 'private', terminal: false };
  const state = { connectionState: 'open', lastTurnOutcome: 'complete', delegations: [child] };
  assert.equal(selectDisplayStatus(state).label, 'Waiting on subagents · 1');
  const activity = selectRunActivity(state);
  assert.equal(activity.summary, 'web_search');
  assert.equal(activity.steps.length, 1);
  assert.doesNotMatch(JSON.stringify(activity), /private/);
  child.terminal = true;
  assert.equal(selectDisplayStatus(state).label, 'Turn complete');
  assert.deepEqual(selectRunActivity(state).steps, []);
});

test('running session restart cannot adopt a prior turn tool progress', () => {
  let state = { ...createInitialChatState(), connectionState: 'open', liveSessionId: 'live' };
  state = chatReducer(state, { type: 'user.message', payload: { text: 'first' } });
  state = event(state, 'tool.start', { tool_id: 'old', name: 'old tool' });
  state = event(state, 'message.complete', { status: 'complete' });
  const oldTurn = state.activeTurnId;
  state = event(state, 'session.info', { running: true });
  assert.ok(state.activeTurnId);
  assert.notEqual(state.activeTurnId, oldTurn);
  const restarted = state;
  state = event(state, 'tool.progress', { tool_id: 'old', name: 'old tool' });
  assert.strictEqual(state, restarted);
  assert.doesNotMatch(selectRunStatus(state).join(' '), /old tool/);
});
