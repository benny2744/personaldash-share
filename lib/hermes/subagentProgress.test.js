import test from 'node:test';
import assert from 'node:assert/strict';
import { chatReducer, createInitialChatState, countPendingDelegations } from './chatReducer.js';
import { selectDisplayStatus, selectRunActivity } from './displayStatus.js';
import { selectRunStatus } from './commandStatus.js';

// Fixtures mirror the gateway SubagentEventPayload contract
// (tui_gateway/contracts/events.py): identity + counters only — child text
// fields exist on frames here precisely to prove they are NEVER stored.
const event = (state, type, payload = {}) => chatReducer(state, { type: 'event', payload: { type, payload } });
const openState = () => chatReducer(createInitialChatState(), { type: 'connection', payload: 'open' });

function turnWithChild() {
  let state = openState();
  state = chatReducer(state, { type: 'user.message', payload: { text: 'delegate please' } });
  state = event(state, 'message.start');
  state = event(state, 'tool.start', { tool_id: 'd1', name: 'delegate_task' });
  state = event(state, 'subagent.spawn_requested', {
    subagent_id: 'sa-1', parent_id: null, depth: 1, goal: 'Check the quarterly report',
    task_count: 2, task_index: 0, delegation_id: 'deleg_1',
  });
  return state;
}

test('subagent frames build a metadata-only child registry', () => {
  let state = turnWithChild();
  assert.equal(countPendingDelegations(state.delegations), 1);
  state = event(state, 'subagent.start', { subagent_id: 'sa-1', depth: 1, goal: 'Check the quarterly report', model: 'm1', toolsets: ['terminal'] });
  state = event(state, 'subagent.tool', { subagent_id: 'sa-1', tool_name: 'web_search', tool_count: 1, text: 'SECRET CHILD OUTPUT', tool_preview: 'als secret' });
  state = event(state, 'subagent.tool', { subagent_id: 'sa-1', tool_preview: 'private tool preview without a name' });
  state = event(state, 'subagent.progress', { subagent_id: 'sa-1', tool_count: 3, text: 'thought stream' });
  const child = state.delegations.find((item) => item.id === 'sa-1');
  assert.equal(child.status, 'running');
  assert.equal(child.tool_count, 3);
  assert.equal(child.last_tool, 'web_search');
  assert.equal(child.model, 'm1');
  assert.equal(child.goal, 'Check the quarterly report');
  // Privacy boundary: no child text/output/thinking is ever stored.
  for (const key of ['text', 'summary', 'output_tail', 'tool_preview']) assert.equal(child[key], undefined);
  // Progress frames keep the running turn fresh, not stale.
  assert.ok(state.runStatus.lastProgressAt >= state.runStatus.startedAt);
  // Inline detail names the running child tool while the turn works.
  state = { ...state, connectionState: 'open' };
  assert.match(selectRunActivity(state).steps.at(-1).name, /Subagent 1 · web_search/);
});

test('completion after the turn settled keeps working evidence until it lands, then clears', () => {
  let state = turnWithChild();
  state = event(state, 'tool.complete', { tool_id: 'd1', name: 'delegate_task' });
  state = event(state, 'message.complete', { text: 'dispatched', status: 'complete' });
  // Dispatch turn settled but the child is still outstanding: header must not
  // fall to a bare "Turn complete".
  const header = selectDisplayStatus(state, null, null);
  assert.equal(header.tone, 'working');
  assert.equal(header.label, 'Waiting on subagents · 1');
  assert.match(selectRunStatus(state).join(' '), /Waiting on subagents/);
  state = event(state, 'subagent.complete', { subagent_id: 'sa-1', status: 'completed', duration_seconds: 12.4, summary: 'private result text' });
  const child = state.delegations.find((item) => item.id === 'sa-1');
  assert.equal(child.terminal, true);
  assert.equal(child.duration_s, 12.4);
  assert.equal(child.summary, undefined);
  assert.equal(countPendingDelegations(state.delegations), 0);
  assert.equal(selectDisplayStatus(state, null, null).label, 'Turn complete');
  assert.ok(state.activity.some((item) => item.kind === 'delegation' && /finished/.test(item.text)));
  const lateProgress = event(state, 'subagent.progress', { subagent_id: 'sa-1', tool_count: 4 });
  assert.equal(lateProgress.delegations[0].terminal, true);
});

test('failed children surface as warnings and never reopen a terminal turn', () => {
  let state = turnWithChild();
  state = event(state, 'message.complete', { status: 'complete' });
  state = event(state, 'subagent.complete', { subagent_id: 'sa-1', status: 'stalled' });
  const child = state.delegations.find((item) => item.id === 'sa-1');
  assert.equal(child.status, 'failed');
  assert.equal(child.terminal, true);
  assert.equal(state.running, false);
  assert.ok(state.activity.some((item) => item.kind === 'delegation' && item.level === 'warning'));
});

test('frames without identity still register; hydrate trusts the live registry', () => {
  let state = { ...turnWithChild(), liveSessionId: 'live' };
  state = chatReducer(state, { type: 'delegations.hydrate', payload: { liveSessionId: 'live', baseline: state.delegations, subagents: [
    { subagent_id: 'sa-1', status: 'running', tool_count: 7, last_tool: 'terminal', goal: 'Check the quarterly report', depth: 1 },
    { subagent_id: 'sa-9', status: 'running', tool_count: 0, goal: 'Fresh from registry', depth: 1, model: 'm2' },
  ] } });
  const ids = state.delegations.map((item) => item.id);
  assert.deepEqual([...ids].sort(), ['sa-1', 'sa-9']);
  // Ghost non-terminal children the registry no longer lists were dropped:
  state = event(state, 'subagent.start', { goal: 'will not survive', depth: 1 }); // id-less frame adds one
  const ghostId = state.delegations[state.delegations.length - 1].id;
  state = chatReducer(state, { type: 'delegations.hydrate', payload: { liveSessionId: 'live', baseline: state.delegations, subagents: [{ subagent_id: 'sa-1', status: 'running', depth: 1 }] } });
  assert.ok(!state.delegations.some((item) => item.id === ghostId));
  assert.ok(state.delegations.some((item) => item.id === 'sa-1'));
});

test('a late reconnect list restores siblings without rolling back newer child events', () => {
  let state = { ...turnWithChild(), liveSessionId: 'live' };
  state = event(state, 'subagent.start', { subagent_id: 'missing' });
  const baseline = state.delegations;
  state = event(state, 'subagent.tool', { subagent_id: 'sa-1', tool_count: 5, tool_name: 'search' });
  state = event(state, 'subagent.complete', { subagent_id: 'finished', status: 'completed' });
  state = event(state, 'subagent.start', { subagent_id: 'just-started' });
  const reply = { type: 'delegations.hydrate', payload: {
    liveSessionId: 'live', baseline, subagents: [
      { subagent_id: 'sa-1', tool_count: 2 },
      { subagent_id: 'sibling', status: 'running' },
      { subagent_id: 'finished', status: 'running' },
    ],
  } };
  const merged = chatReducer(state, reply);
  const byId = new Map(merged.delegations.map(child => [child.id, child]));
  assert.equal(byId.get('sa-1').tool_count, 5);
  assert.equal(byId.get('sa-1').last_tool, 'search');
  assert.equal(byId.get('finished').status, 'completed');
  assert.equal(byId.get('sibling').status, 'running');
  assert.ok(byId.has('just-started'));
  assert.ok(!byId.has('missing'));
  for (const guard of [{ liveSessionId: 'other' }, { switching: true }, { connectionState: 'closed' }]) {
    const changed = { ...state, ...guard };
    assert.equal(chatReducer(changed, reply), changed);
  }
});

test('session switching and reconnect hygiene', () => {
  let state = turnWithChild();
  state = chatReducer(state, { type: 'session.bound', payload: { liveSessionId: 'other-session' } });
  assert.deepEqual(state.delegations, []);
  state = chatReducer(state, { type: 'history.loaded', payload: { messages: [], preserveActivity: true } });
  assert.deepEqual(state.delegations, []); // bound switch already cleared
  state = event(state, 'subagent.start', { subagent_id: 'sa-2', goal: 'x', depth: 1 });
  state = chatReducer(state, { type: 'history.loaded', payload: { messages: [], preserveActivity: true } });
  assert.equal(state.delegations.length, 1); // same-session rehydration keeps children
});

test('outstanding children stay visible next to failed and interrupted outcomes', () => {
  let state = turnWithChild();
  state = event(state, 'message.complete', { status: 'error' });
  state = chatReducer(state, { type: 'mark.interrupted', payload: {} });
  state = { ...state, lastTurnOutcome: 'failed' };
  const failed = selectDisplayStatus(state, null, null);
  assert.equal(failed.tone, 'failure');
  assert.equal(failed.label, 'Failed · 1 subagent outstanding');
  // Disconnect never asserts live waiting state.
  const gone = selectDisplayStatus({ ...state, connectionState: 'closed' }, null, null);
  assert.match(gone.label, /^Connection uncertain/);
});

test('certified completion is not overturned without live evidence', () => {
  const persistent = { tone: 'complete', label: 'All local tracked work finished', fresh: true, detail: '' };
  assert.equal(selectDisplayStatus({ connectionState: 'open', delegations: [] }, persistent, null).tone, 'complete');
  // But a fresh roster count does overturn the bare complete label.
  assert.match(selectDisplayStatus({ connectionState: 'open', delegations: [] }, persistent, { tone: 'working', label: 'Background work · 1 active' }).label, /Background work/);
});
