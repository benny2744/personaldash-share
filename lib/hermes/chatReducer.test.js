import { describe, it, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chatReducer,
  createInitialChatState,
  normalizeHistoryMessages,
  toolsFromNormalizedHistory,
} from './chatReducer.js';
import { buildSessionStats } from './sessionStats.js';
import { normalizePanelState } from './panelState.js';

describe('normalizeHistoryMessages', () => {
  it('shows the invocation when REST returns model-facing skill instructions', () => {
    const header = '[IMPORTANT: The user has invoked the "outline" skill. The full skill content is loaded below.]';
    const body = header + '\nPrivate skill instructions.\n\nThe user has provided the following instruction alongside the skill invocation: write this\n\n[Runtime note: internal]';
    const history = normalizeHistoryMessages([{role: 'user', content: body}, {role: 'user', content: header + '\nPrivate body'}]);
    assert.deepEqual(history.map(row => row.content), ['/outline write this', '/outline']);
  });

  it('marks REST/history rows as canonical (not provisional)', () => {
    const messages = normalizeHistoryMessages([
      { role: 'user', content: 'hi', id: 1 },
      { role: 'assistant', content: 'hello', id: 2 },
      { role: 'user', content: 'again' },
    ]);
    assert.equal(messages[0].provisional, false);
    assert.equal(messages[1].provisional, false);
    assert.equal(messages[2].provisional, false);
  });

  it('marks live user messages and streaming assistant rows as provisional', () => {
    let state = createInitialChatState();
    state = chatReducer(state, {
      type: 'session.bound',
      payload: { liveSessionId: 'live-s1', storedSessionId: 'stored-s1' },
    });
    state = chatReducer(state, {
      type: 'user.message',
      payload: { text: 'go' },
    });
    assert.equal(state.messages[0].provisional, true);

    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'message.delta',
        session_id: 'live-s1',
        payload: { text: 'Hi' },
      },
    });
    assert.equal(state.messages[1].provisional, true);

    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'message.complete',
        session_id: 'live-s1',
        payload: { text: 'Hi there' },
      },
    });
    assert.equal(state.messages[1].provisional, true);
  });

  it('marks fallback history as provisional when requested', () => {
    let state = createInitialChatState();
    state = chatReducer(state, {
      type: 'history.loaded',
      payload: {
        messages: [
          { role: 'user', content: 'hi' },
          { role: 'assistant', content: 'yo' },
        ],
        provisional: true,
      },
    });
    assert.equal(state.messages[0].provisional, true);
    assert.equal(state.messages[1].provisional, true);
  });

  it('keeps roles, flattens array content, and assigns turn ids', () => {
    const messages = normalizeHistoryMessages([
      { role: 'user', content: 'hi' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'hello' },
          { type: 'text', text: ' world' },
        ],
      },
      { role: 'user', content: 'again' },
      { role: 'assistant', content: 'ok' },
    ]);
    assert.equal(messages[0].role, 'user');
    assert.equal(messages[1].content, 'hello\n world');
    assert.equal(messages[1].streaming, false);
    assert.ok(messages[0].turn_id);
    assert.equal(messages[0].turn_id, messages[1].turn_id);
    assert.notEqual(messages[0].turn_id, messages[2].turn_id);
    assert.equal(messages[2].turn_id, messages[3].turn_id);
  });

  it('folds tool history rows into tool cards with the same turn id', () => {
    const messages = normalizeHistoryMessages([
      { role: 'user', content: 'do it' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'c1', function: { name: 'write_file' } }],
      },
      {
        role: 'tool',
        tool_call_id: 'c1',
        tool_name: 'write_file',
        content: 'Wrote demo.md',
      },
      { role: 'assistant', content: 'Done' },
    ]);
    const tools = toolsFromNormalizedHistory(messages);
    assert.equal(tools.length, 1);
    assert.equal(tools[0].tool_id, 'c1');
    assert.equal(tools[0].turn_id, messages[0].turn_id);
  });

  it('accepts gateway session.resume {text} rows and tool name/context', () => {
    // Matches Hermes tui_gateway _history_to_messages / session.resume display shape.
    const messages = normalizeHistoryMessages([
      { role: 'user', text: 'hello' },
      {
        role: 'assistant',
        text: 'yo',
        reasoning: 'thoughts',
      },
      { role: 'tool', name: 'search', context: 'query=visa' },
      { role: 'assistant', text: 'Saved your note.' },
    ]);
    assert.equal(messages[0].content, 'hello');
    assert.equal(messages[1].content, 'yo');
    assert.equal(messages[1].reasoning, 'thoughts');
    assert.equal(messages[2].role, 'tool');
    assert.equal(messages[2].tool_name, 'search');
    assert.equal(messages[2].content, 'query=visa');
    assert.equal(messages[3].content, 'Saved your note.');
    assert.equal(messages[0].turn_id, messages[1].turn_id);
    assert.equal(messages[0].turn_id, messages[2].turn_id);
    assert.equal(messages[0].turn_id, messages[3].turn_id);

    const tools = toolsFromNormalizedHistory(messages);
    assert.equal(tools.length, 1);
    assert.equal(tools[0].name, 'search');
    assert.equal(tools[0].result, 'query=visa');
    assert.equal(tools[0].turn_id, messages[0].turn_id);
  });
});

describe('chatReducer', () => {
  it('binds live and stored session ids separately', () => {
    let state = createInitialChatState();
    state = chatReducer(state, {
      type: 'session.bound',
      payload: {
        liveSessionId: 'live1234',
        storedSessionId: 'stored-abc',
        title: 'Demo',
      },
    });
    assert.equal(state.liveSessionId, 'live1234');
    assert.equal(state.storedSessionId, 'stored-abc');
    assert.equal(state.title, 'Demo');
  });

  it('streams deltas and completes assistant messages', () => {
    let state = createInitialChatState();
    state = chatReducer(state, {
      type: 'session.bound',
      payload: { liveSessionId: 's1', storedSessionId: 's1' },
    });
    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'message.delta',
        session_id: 's1',
        payload: { text: 'Hel' },
      },
    });
    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'message.delta',
        session_id: 's1',
        payload: { text: 'lo' },
      },
    });
    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'message.complete',
        session_id: 's1',
        payload: { text: 'Hello' },
      },
    });
    assert.equal(state.messages.length, 1);
    assert.equal(state.messages[0].content, 'Hello');
    assert.equal(state.messages[0].streaming, false);
    assert.equal(state.running, false);
  });

  it('reconciles tools by tool_id, attaches turn ids, and collects artifacts', () => {
    let state = createInitialChatState();
    state = chatReducer(state, {
      type: 'session.bound',
      payload: { liveSessionId: 's1', storedSessionId: 's1' },
    });
    state = chatReducer(state, {
      type: 'user.message',
      payload: { text: 'write a note' },
    });
    const turnId = state.activeTurnId;
    assert.ok(turnId);
    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'tool.start',
        session_id: 's1',
        payload: { tool_id: 't1', name: 'write_file' },
      },
    });
    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'tool.complete',
        session_id: 's1',
        payload: {
          tool_id: 't1',
          name: 'write_file',
          result_text: 'Wrote ./notes/demo.md successfully',
          todos: [{ id: '1', content: 'Ship chat', status: 'pending' }],
        },
      },
    });
    assert.equal(state.tools.length, 1);
    assert.equal(state.tools[0].status, 'complete');
    assert.equal(state.tools[0].turn_id, turnId);
    assert.equal(state.todos[0].content, 'Ship chat');
    assert.ok(state.artifacts.some((item) => item.path.includes('demo.md')));
    // Tool events should not spam the diagnostics activity feed.
    assert.equal(
      state.activity.filter((item) => item.kind === 'tool').length,
      0,
    );
  });

  it('preserves tool details across sparse progress updates', () => {
    let state = createInitialChatState();
    state = chatReducer(state, { type: 'session.bound', payload: { liveSessionId: 's1' } });
    const event = (type, payload) => ({ type: 'event', payload: { type, session_id: 's1', payload } });
    state = chatReducer(state, event('tool.start', { tool_id: 't1', name: 'read_file', args: { path: 'note' } }));
    state = chatReducer(state, event('tool.progress', { tool_id: 't1', progress: 2, total: 5, message: 'Reading' }));
    assert.equal(state.tools[0].name, 'read_file');
    assert.deepEqual(state.tools[0].args, { path: 'note' });
    assert.equal(state.tools[0].progress, 2);
    assert.equal(state.tools[0].total, 5);
    assert.equal(state.tools[0].message, 'Reading');
  });

  it('loads history tools instead of wiping them', () => {
    let state = createInitialChatState();
    state = chatReducer(state, {
      type: 'history.loaded',
      payload: {
        storedSessionId: 'hist-1',
        messages: [
          { role: 'user', content: 'hi' },
          {
            role: 'tool',
            tool_call_id: 'c9',
            tool_name: 'read_file',
            content: 'hello',
          },
          { role: 'assistant', content: 'done' },
        ],
      },
    });
    assert.equal(state.tools.length, 1);
    assert.equal(state.tools[0].tool_id, 'c9');
    assert.equal(state.tools[0].turn_id, state.messages[0].turn_id);
  });

  it('ignores stale events from other live sessions', () => {
    let state = createInitialChatState();
    state = chatReducer(state, {
      type: 'session.bound',
      payload: { liveSessionId: 'current', storedSessionId: 'current' },
    });
    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'message.delta',
        session_id: 'old',
        payload: { text: 'stale' },
      },
    });
    assert.equal(state.messages.length, 0);
  });

  it('updates the canonical model from a session.info event', () => {
    let state = createInitialChatState();
    state = chatReducer(state, {
      type: 'session.bound',
      payload: {
        liveSessionId: 'live-s1',
        storedSessionId: 's1',
        model: 'qwen3.8-flash',
      },
    });
    assert.equal(state.model, 'qwen3.8-flash');
    // A /model switch (via slash.exec) re-emits session.info with the new model.
    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'session.info',
        session_id: 'live-s1',
        payload: { model: 'qwen3.7-plus' },
      },
    });
    assert.equal(state.model, 'qwen3.7-plus');
  });

  it('ignores a session.info model update from a stale session id', () => {
    let state = createInitialChatState();
    state = chatReducer(state, {
      type: 'session.bound',
      payload: {
        liveSessionId: 'live-current',
        storedSessionId: 'cur',
        model: 'qwen3.8-flash',
      },
    });
    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'session.info',
        session_id: 'live-old',
        payload: { model: 'gpt-5.2' },
      },
    });
    assert.equal(state.model, 'qwen3.8-flash');
  });

  it('marks interrupted turns after disconnect', () => {
    let state = createInitialChatState();
    state = chatReducer(state, {
      type: 'session.bound',
      payload: { liveSessionId: 's1', storedSessionId: 's1' },
    });
    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'message.delta',
        session_id: 's1',
        payload: { text: 'partial' },
      },
    });
    state = chatReducer(state, { type: 'mark.interrupted' });
    assert.equal(state.interrupted, true);
    assert.equal(state.messages[0].interrupted, true);
    assert.equal(state.running, false);
  });

  it('tracks connection recovery activity', () => {
    let state = createInitialChatState();
    state = chatReducer(state, { type: 'connection', payload: 'closed' });
    state = chatReducer(state, { type: 'connection', payload: 'open' });
    assert.ok(state.activity.some((item) => /disconnected/i.test(item.text)));
    assert.ok(state.activity.some((item) => /connected/i.test(item.text)));
  });
});

describe('clarify prompts', () => {
  it('normalizes single-question clarify requests (live shape)', () => {
    let state = createInitialChatState();
    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'clarify.request',
        session_id: 's1',
        payload: {
          request_id: 'r1',
          question: 'Which format?',
          choices: ['md', 'pdf (Recommended)'],
        },
      },
    });
    assert.equal(state.clarify.batch, false);
    assert.equal(state.clarify.request_id, 'r1');
    assert.equal(state.clarify.question, 'Which format?');
    assert.deepEqual(state.clarify.choices, ['md', 'pdf (Recommended)']);
  });

  it('normalizes batch clarify requests with per-question state', () => {
    let state = createInitialChatState();
    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'clarify.request',
        session_id: 's1',
        payload: {
          request_id: 'rb',
          questions: [
            { qid: 'q0', question: 'Title?', choices: ['A', 'B'] },
            {
              qid: 'q1',
              question: 'Tags?',
              choices: ['x', 'y'],
              multi_select: true,
            },
          ],
        },
      },
    });
    assert.equal(state.clarify.batch, true);
    assert.equal(state.clarify.request_id, 'rb');
    assert.equal(state.clarify.questions.length, 2);
    assert.equal(state.clarify.questions[0].qid, 'q0');
    assert.deepEqual(state.clarify.questions[0].choices, ['A', 'B']);
    assert.equal(state.clarify.questions[1].multi_select, true);
    assert.equal(state.clarify.questions[0].answered, false);
  });

  it('marks batch questions answered via clarify.answer', () => {
    let state = createInitialChatState();
    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'clarify.request',
        session_id: 's1',
        payload: {
          request_id: 'rb',
          questions: [
            { qid: 'q0', question: 'Title?', choices: ['A'] },
            { qid: 'q1', question: 'Tags?', choices: ['x'] },
          ],
        },
      },
    });
    state = chatReducer(state, {
      type: 'clarify.answer',
      payload: { questionId: 'q0', answer: 'A' },
    });
    assert.equal(state.clarify.questions[0].answered, true);
    assert.equal(state.clarify.questions[0].answer, 'A');
    assert.equal(state.clarify.questions[1].answered, false);
  });

  it('rehydrates pending approval + clarify after resume (prompt.pending)', () => {
    let state = createInitialChatState();
    // history.loaded clears prompts — pending rehydration must survive it.
    state = chatReducer(state, {
      type: 'history.loaded',
      payload: { messages: [{ role: 'user', content: 'hi' }] },
    });
    state = chatReducer(state, {
      type: 'prompt.pending',
      payload: {
        approval: { request_id: 'a1', command: 'rm -rf /tmp/x' },
        clarify: {
          request_id: 'rb',
          questions: [
            { qid: 'q0', question: 'Title?', choices: ['A', 'B'] },
            { qid: 'q1', question: 'Tags?', choices: ['x', 'y'] },
          ],
          answers: { q0: 'A' },
        },
      },
    });
    assert.equal(state.approval.request_id, 'a1');
    assert.equal(state.approval.command, 'rm -rf /tmp/x');
    assert.deepEqual(state.approval.choices, [
      'once',
      'session',
      'always',
      'deny',
    ]);
    assert.equal(state.clarify.batch, true);
    assert.equal(state.clarify.questions[0].answered, true);
    assert.equal(state.clarify.questions[0].answer, 'A');
    assert.equal(state.clarify.questions[1].answered, false);
  });

  it('rehydrates a single-question pending clarify', () => {
    let state = createInitialChatState();
    state = chatReducer(state, {
      type: 'prompt.pending',
      payload: {
        clarify: { request_id: 'r1', question: 'Proceed?', choices: ['yes'] },
      },
    });
    assert.equal(state.clarify.batch, false);
    assert.equal(state.clarify.question, 'Proceed?');
    assert.equal(state.approval, null);
  });

  it('clear.prompt clears rehydrated prompts', () => {
    let state = createInitialChatState();
    state = chatReducer(state, {
      type: 'prompt.pending',
      payload: { approval: { request_id: 'a1', command: 'ls' } },
    });
    state = chatReducer(state, { type: 'clear.prompt' });
    assert.equal(state.approval, null);
    assert.equal(state.clarify, null);
  });
});

describe('server→client prompt requests (protocol v7)', () => {
  const serverRequest = (id, method, params) => ({
    type: 'serverRequest.prompt',
    payload: { request: { id, method, params } },
  });

  it('maps an approval request onto the approval card with its srq id', () => {
    let state = createInitialChatState();
    state = chatReducer(
      state,
      serverRequest('srq-a1', 'approval', {
        session_id: 's1',
        request_id: 'qa1',
        command: 'ssh alex@example.com',
        choices: ['once', 'session', 'always', 'deny'],
      }),
    );
    assert.equal(state.approval.srq_id, 'srq-a1');
    assert.equal(state.approval.request_id, 'qa1');
    assert.equal(state.approval.command, 'ssh alex@example.com');
    assert.equal(state.approval.session_id, undefined);
    assert.equal(state.approval.kind, 'approval');
    assert.equal(
      state.activity.some((entry) => entry.kind === 'approval'),
      true,
    );
  });

  it('maps a batch clarify request and restores locked answers', () => {
    let state = createInitialChatState();
    state = chatReducer(
      state,
      serverRequest('srq-c1', 'clarify', {
        session_id: 's1',
        questions: [
          { qid: 'q0', question: 'Title?', choices: ['A', 'B'] },
          { qid: 'q1', question: 'Tags?' },
        ],
        answers: { q0: 'A' },
      }),
    );
    assert.equal(state.clarify.srq_id, 'srq-c1');
    assert.equal(state.clarify.batch, true);
    assert.equal(state.clarify.questions[0].answered, true);
    assert.equal(state.clarify.questions[0].answer, 'A');
    assert.equal(state.clarify.questions[1].answered, false);
  });

  it('maps sudo and secret requests onto the secret cards', () => {
    let state = createInitialChatState();
    state = chatReducer(
      state,
      serverRequest('srq-s1', 'sudo', {
        session_id: 's1',
        command: 'systemctl restart nginx',
      }),
    );
    assert.equal(state.sudo.srq_id, 'srq-s1');
    assert.match(state.sudo.prompt, /systemctl restart nginx/);

    state = chatReducer(
      state,
      serverRequest('srq-s2', 'secret', {
        session_id: 's1',
        env_var: 'API_KEY',
        prompt: 'Provide the API key',
      }),
    );
    assert.equal(state.secret.srq_id, 'srq-s2');
    assert.equal(state.secret.prompt, 'Provide the API key');
    assert.equal(state.sudo.srq_id, 'srq-s1');
  });

  it('ignores unknown request methods without touching state', () => {
    let state = createInitialChatState();
    state = chatReducer(
      state,
      serverRequest('srq-x1', 'tour', { session_id: 's1', action: 'start' }),
    );
    assert.equal(state.approval, null);
    assert.equal(state.clarify, null);
    assert.equal(state.sudo, null);
    assert.equal(state.secret, null);
  });

  it('request.cancel clears only the card carrying that srq id', () => {
    let state = createInitialChatState();
    state = chatReducer(
      state,
      serverRequest('srq-a1', 'approval', {
        session_id: 's1',
        command: 'ls',
      }),
    );
    state = chatReducer(
      state,
      serverRequest('srq-s2', 'secret', {
        session_id: 's1',
        env_var: 'API_KEY',
        prompt: 'Key?',
      }),
    );
    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'request.cancel',
        payload: { id: 'srq-a1', method: 'approval', reason: 'timeout' },
      },
    });
    assert.equal(state.approval, null);
    assert.equal(state.secret.srq_id, 'srq-s2');

    // A cancel for an unrelated id leaves the card alone.
    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'request.cancel',
        payload: { id: 'srq-other', method: 'secret', reason: 'resolved' },
      },
    });
    assert.equal(state.secret.srq_id, 'srq-s2');
  });

  it('session-scoped server requests feed the streaming turn state', () => {
    // The request arrives mid-turn: the hook dispatches the card while the
    // agent is still running, and the card must not flip `running` off.
    let state = createInitialChatState();
    state = chatReducer(state, {
      type: 'session.bound',
      payload: { liveSessionId: 's1', storedSessionId: 's1' },
    });
    state = chatReducer(state, {
      type: 'event',
      payload: { type: 'message.start', session_id: 's1', payload: {} },
    });
    state = chatReducer(
      state,
      serverRequest('srq-a1', 'approval', { session_id: 's1', command: 'ls' }),
    );
    assert.equal(state.running, true);
    assert.equal(state.approval.srq_id, 'srq-a1');
  });
});

describe('normalizePanelState', () => {
  it('clamps widths and validates tabs', () => {
    const state = normalizePanelState({
      sessionsWidth: 10,
      workspaceWidth: 9999,
      workspaceTab: 'nope',
    });
    assert.equal(state.sessionsWidth, 200);
    assert.equal(state.workspaceWidth, 520);
    assert.equal(state.workspaceTab, 'files');
  });

  it('preserves a selected workspace logs tab', () => {
    assert.equal(normalizePanelState({ workspaceTab: 'logs' }).workspaceTab, 'logs');
  });

  it('defaults session stats open and preserves the toggle', () => {
    assert.equal(normalizePanelState({}).statsOpen, true);
    assert.equal(normalizePanelState({ statsOpen: false }).statsOpen, false);
  });
});

describe('session usage stats', () => {
  const usage = { model: 'qwen3.8-flash', input: 100, output: 50, total: 150, calls: 2 };

  it('captures usage from session.info, session.usage ticks, and message.complete', () => {
    let state = createInitialChatState();
    state = chatReducer(state, {
      type: 'session.bound',
      payload: { liveSessionId: 'live-s1', storedSessionId: 'stored-s1' },
    });
    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'session.usage',
        session_id: 'live-s1',
        payload: { usage },
      },
    });
    assert.equal(state.usage.total, 150);

    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'session.info',
        session_id: 'live-s1',
        payload: { usage: { ...usage, total: 200 } },
      },
    });
    assert.equal(state.usage.total, 200);

    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'message.complete',
        session_id: 'live-s1',
        payload: { text: 'done', usage: { ...usage, total: 300 } },
      },
    });
    assert.equal(state.usage.total, 300);
  });

  it('ignores usage ticks from a stale session', () => {
    let state = createInitialChatState();
    state = chatReducer(state, {
      type: 'session.bound',
      payload: { liveSessionId: 'live-s2' },
    });
    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'session.usage',
        session_id: 'live-s1',
        payload: { usage },
      },
    });
    assert.equal(state.usage, null);
  });

  it('resets usage and cold stats when the live session changes', () => {
    let state = createInitialChatState();
    state = chatReducer(state, {
      type: 'usage.set',
      payload: usage,
    });
    state = chatReducer(state, {
      type: 'stats.cold',
      payload: { message_count: 4, estimated_cost_usd: 0.01 },
    });
    state = chatReducer(state, {
      type: 'session.bound',
      payload: { liveSessionId: 'live-next' },
    });
    assert.equal(state.usage, null);
    assert.equal(state.coldStats, null);
  });

  it('keeps usage across a rename rebind (same session)', () => {
    let state = createInitialChatState();
    state = chatReducer(state, {
      type: 'session.bound',
      payload: { liveSessionId: 'live-s1' },
    });
    state = chatReducer(state, { type: 'usage.set', payload: usage });
    state = chatReducer(state, {
      type: 'session.bound',
      payload: { liveSessionId: 'live-s1', title: 'Renamed' },
    });
    assert.equal(state.usage.total, 150);
  });
});

describe('buildSessionStats', () => {
  const cold = {
    input_tokens: 90,
    output_tokens: 13299,
    reasoning_tokens: 6582,
    cache_read_tokens: 816729,
    cache_write_tokens: 82447,
    api_call_count: 15,
    message_count: 43,
    tool_call_count: 27,
    estimated_cost_usd: 0.05,
  };

  it('historical session: cold row alone fills tokens, cache, counts, cost', () => {
    const stats = buildSessionStats(null, cold, null);
    assert.equal(stats.total, 19971);
    assert.equal(stats.calls, 15);
    assert.equal(stats.cacheHitPct, 91);
    assert.equal(stats.cacheRead, 816729);
    assert.equal(stats.messageCount, 43);
    assert.equal(stats.estimatedCost, 0.05);
  });

  it('zero live snapshot never masks cold totals', () => {
    const zeros = { input: 0, output: 0, reasoning: 0, total: 0, calls: 0 };
    const stats = buildSessionStats(zeros, cold, zeros);
    assert.equal(stats.input, 90);
    assert.equal(stats.output, 13299);
    assert.equal(stats.calls, 15);
  });

  it('baseline delta stacks live activity on top of cold history', () => {
    const baseline = { input: 0, output: 0, reasoning: 0, calls: 0 };
    const live = { input: 500, output: 800, reasoning: 200, calls: 2 };
    const stats = buildSessionStats(live, cold, baseline);
    assert.equal(stats.input, 590);
    assert.equal(stats.output, 14099);
    assert.equal(stats.reasoning, 6782);
    assert.equal(stats.calls, 17);
  });

  it('fresh session (no cold row) shows live values directly', () => {
    const live = { input: 500, output: 800, total: 1300, calls: 1 };
    const stats = buildSessionStats(live, null, null);
    assert.equal(stats.input, 500);
    assert.equal(stats.total, 1300);
    assert.equal(stats.calls, 1);
  });

  it('falls back to live cache_hit_pct when cold cache data is absent', () => {
    const stats = buildSessionStats(
      { cache_hit_pct: 55 },
      { input_tokens: 10 },
      null,
    );
    assert.equal(stats.cacheHitPct, 55);
  });

  it('live-only fields (context, latency) ignore cold rows', () => {
    const stats = buildSessionStats(
      { context_used: 1000, context_max: 8000, context_percent: 12, avg_tps: 42 },
      cold,
      null,
    );
    assert.equal(stats.contextUsed, 1000);
    assert.equal(stats.contextMax, 8000);
    assert.equal(stats.avgTps, 42);
  });
});

describe('usage baseline', () => {
  it('captures the resume baseline alongside the live snapshot', () => {
    let state = createInitialChatState();
    state = chatReducer(state, { type: 'usage.baseline', payload: { total: 100 } });
    state = chatReducer(state, { type: 'usage.set', payload: { total: 150 } });
    assert.equal(state.usageBaseline.total, 100);
    assert.equal(state.usage.total, 150);
  });

  it('rebases when counters restart below the baseline (agent re-attach)', () => {
    let state = createInitialChatState();
    state = chatReducer(state, { type: 'usage.baseline', payload: { total: 100 } });
    state = chatReducer(state, { type: 'event', payload: {
      type: 'session.usage', session_id: 'live-s1', payload: { usage: { total: 30 } },
    } });
    assert.equal(state.usageBaseline.total, 30);
    assert.equal(state.usage.total, 30);
  });

  it('keeps the baseline while counters grow above it', () => {
    let state = createInitialChatState();
    state = chatReducer(state, { type: 'usage.baseline', payload: { total: 100 } });
    state = chatReducer(state, { type: 'event', payload: {
      type: 'session.usage', session_id: 'live-s1', payload: { usage: { total: 140 } },
    } });
    assert.equal(state.usageBaseline.total, 100);
    assert.equal(state.usage.total, 140);
  });

  it('resets baseline on session switch and ignores stale-session ticks', () => {
    let state = createInitialChatState();
    state = chatReducer(state, {
      type: 'session.bound',
      payload: { liveSessionId: 'live-s1' },
    });
    state = chatReducer(state, { type: 'usage.baseline', payload: { total: 100 } });
    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'session.usage',
        session_id: 'stale',
        payload: { usage: { total: 999 } },
      },
    });
    assert.equal(state.usage, null);
    state = chatReducer(state, {
      type: 'session.bound',
      payload: { liveSessionId: 'live-next' },
    });
    assert.equal(state.usageBaseline, null);
    assert.equal(state.usage, null);
  });
});

describe('session switching guard', () => {
  // A bound session with one live turn in flight — the state a user is left
  // in when they click another session in the sidebar.
  const liveState = () => {
    let state = createInitialChatState();
    state = chatReducer(state, { type: 'connection', payload: 'open' });
    state = chatReducer(state, {
      type: 'session.bound',
      payload: {
        liveSessionId: 'live-1',
        storedSessionId: 'stored-1',
        title: 'Old chat',
        model: 'm-1',
      },
    });
    state = chatReducer(state, { type: 'user.message', payload: { text: 'hi' } });
    return state;
  };

  it('session.switching clears the previous transcript and marks the switch', () => {
    const state = chatReducer(liveState(), {
      type: 'session.switching',
      payload: { previousLiveSessionId: 'live-1' },
    });
    assert.equal(state.switching, true);
    assert.equal(state.switchingFromSessionId, 'live-1');
    assert.deepEqual(state.messages, []);
    assert.equal(state.liveSessionId, null);
    assert.equal(state.storedSessionId, null);
    assert.equal(state.running, false);
    assert.equal(state.title, '');
    // Connection survives the switch — only session state resets.
    assert.equal(state.connectionState, 'open');
  });

  it('drops events for the session being left during the switch', () => {
    let state = chatReducer(liveState(), {
      type: 'session.switching',
      payload: { previousLiveSessionId: 'live-1' },
    });
    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'message.delta',
        session_id: 'live-1',
        payload: { text: 'stale' },
      },
    });
    // The stale delta must not paint a streaming assistant into the fresh view.
    assert.equal(state.messages.length, 0);
  });

  it('keeps dropping old-session events after the cached history lands (bind pending)', () => {
    let state = chatReducer(liveState(), {
      type: 'session.switching',
      payload: { previousLiveSessionId: 'live-1' },
    });
    state = chatReducer(state, {
      type: 'history.loaded',
      payload: {
        messages: [{ role: 'user', content: 'cached', id: 1 }],
        title: 'New chat',
      },
    });
    assert.equal(state.switching, false);
    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'message.delta',
        session_id: 'live-1',
        payload: { text: 'stale' },
      },
    });
    assert.equal(state.messages.length, 1); // only the cached row
  });

  it('session.bound completes the switch: new-session events apply, old ones drop', () => {
    let state = chatReducer(liveState(), {
      type: 'session.switching',
      payload: { previousLiveSessionId: 'live-1' },
    });
    state = chatReducer(state, {
      type: 'session.bound',
      payload: { liveSessionId: 'live-2', storedSessionId: 'stored-2' },
    });
    assert.equal(state.switching, false);
    assert.equal(state.switchingFromSessionId, null);
    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'message.delta',
        session_id: 'live-2',
        payload: { text: 'fresh' },
      },
    });
    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'message.delta',
        session_id: 'live-1',
        payload: { text: 'stale' },
      },
    });
    const assistants = state.messages.filter((m) => m.role === 'assistant');
    assert.equal(assistants.length, 1);
    assert.equal(assistants[0].content, 'fresh');
  });

  it('drops a foreign completion during resume and still accepts the opened session', () => {
    let state = chatReducer(liveState(), {
      type: 'session.switching',
      payload: { previousLiveSessionId: 'live-1' },
    });
    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'message.complete',
        session_id: 'live-b',
        payload: { text: 'PRIVATE from B', status: 'complete' },
      },
    });
    assert.equal(JSON.stringify(state.messages).includes('PRIVATE from B'), false);
    state = chatReducer(state, {
      type: 'session.bound',
      payload: { liveSessionId: 'live-a', storedSessionId: 'stored-a', running: true },
    });
    assert.equal(state.running, true);
    assert.equal(state.terminalTurn, false);
    state = chatReducer(state, {
      type: 'history.loaded',
      payload: {
        messages: [{ role: 'user', content: 'hello', id: 1 }],
        preserveActivity: true,
        storedSessionId: 'stored-a',
      },
    });
    assert.equal(state.running, true);
    assert.equal(state.terminalTurn, false);
    assert.deepEqual(state.messages.map((m) => m.content), ['hello']);
    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'message.delta',
        session_id: 'live-a',
        payload: { text: 'live answer' },
      },
    });
    assert.equal(state.messages.some((m) => String(m.content).includes('live answer')), true);
  });

  it('does not let a resume running flag override a terminal event for that live id', () => {
    let state = chatReducer(liveState(), {
      type: 'session.switching',
      payload: { previousLiveSessionId: 'live-1' },
    });
    state = chatReducer(state, {
      type: 'event',
      payload: {
        type: 'message.complete',
        session_id: 'live-a',
        payload: { status: 'complete' },
      },
    });
    state = chatReducer(state, {
      type: 'session.bound',
      payload: { liveSessionId: 'live-a', storedSessionId: 'stored-a', running: true },
    });
    assert.equal(state.running, false);
    assert.equal(state.terminalTurn, true);
  });

  it('reset.session clears the switching markers', () => {
    let state = chatReducer(liveState(), {
      type: 'session.switching',
      payload: { previousLiveSessionId: 'live-1' },
    });
    state = chatReducer(state, { type: 'reset.session' });
    assert.equal(state.switching, false);
    assert.equal(state.switchingFromSessionId, null);
  });
});


test('failed switch restores the prior transcript and unlocks the prior binding', () => {
 const previous = { ...createInitialChatState(), liveSessionId: 'old', storedSessionId: 'old', title: 'Old', messages: [{id:'m', role:'user', content:'prior'}] };
 const switching = chatReducer(previous, {type:'session.switching', payload:{previousLiveSessionId:'old'}});
 const restored = chatReducer(switching, {type:'session.restore', payload:previous});
 assert.equal(restored.liveSessionId, 'old');
 assert.deepEqual(restored.messages, previous.messages);
 assert.equal(restored.switching, false);
});


test('usage presentation distinguishes unknown from zero and labels sources', async () => {
  const { selectUsagePresentation } = await import('./sessionStats.js');
  const empty = selectUsagePresentation(null, null, null, { connectionState: 'closed', running: false });
  assert.equal(empty.contextPercent, null);
  assert.equal(empty.input, null);
  const zero = selectUsagePresentation({ context_used: 0, context_max: 100, context_percent: 0, input: 0 }, null, null, { connectionState: 'open', running: true });
  assert.equal(zero.contextPercent, 0);
  assert.equal(zero.input, 0);
  assert.match(zero.gatewayLabel, /gateway/i);
  assert.match(selectUsagePresentation({ input: 1 }, {input_tokens: 5}, {input: 1}, {connectionState:'closed'}).gatewayLabel, /last.known/i);
});


test('usage receipt follows accepted snapshots and session lifecycle', () => {
  let state = chatReducer(createInitialChatState(), { type: 'session.bound', payload: { liveSessionId: 'a' } });
  state = chatReducer(state, { type: 'event', payload: { type: 'session.usage', session_id: 'a', payload: { usage: { input: 0 } } } });
  const received = state.usageReceivedAt;
  assert.equal(typeof received, 'number');
  state = chatReducer(state, { type: 'event', payload: { type: 'session.usage', session_id: 'other', payload: { usage: { input: 4 } } } });
  assert.equal(state.usageReceivedAt, received);
  state = chatReducer(state, { type: 'session.bound', payload: { liveSessionId: 'a', title: 'renamed' } });
  assert.equal(state.usageReceivedAt, received);
  state = chatReducer(state, { type: 'session.bound', payload: { liveSessionId: 'b' } });
  assert.equal(state.usageReceivedAt, null);
});


test('usage freshness requires a receipt after reconnect and each new turn', async () => {
  const { selectUsagePresentation } = await import('./sessionStats.js');
  const label = (s) => selectUsagePresentation(s.usage, s.coldStats, s.usageBaseline, s).gatewayLabel;
  const event = (s, type, payload = {}, session_id = 'a') => chatReducer(s, {type:'event', payload:{type, session_id, payload}});
  let s = chatReducer(createInitialChatState(), {type:'connection', payload:'open'});
  s = chatReducer(s, {type:'session.bound', payload:{liveSessionId:'a'}});
  s = event(s, 'session.info', {running:true, usage:{input:1}});
  assert.match(label(s), /^Latest/);
  const received = s.usageReceivedAt;
  s = chatReducer(s, {type:'connection', payload:'closed'});
  s = chatReducer(s, {type:'connection', payload:'open'});
  assert.equal(s.usageReceivedAt, received);
  assert.match(label(s), /^Last-known/);
  s = event(s, 'session.usage', {usage:{input:2}}, 'stale');
  assert.match(label(s), /^Last-known/);
  s = event(s, 'session.usage', {usage:{input:2}});
  assert.match(label(s), /^Latest/);
  s = event(s, 'message.complete', {});
  s = chatReducer(s, {type:'user.message', payload:{text:'next'}});
  assert.match(label(s), /^Last-known/);
  s = event(s, 'session.usage', {usage:{input:3}});
  s = event(s, 'message.start');
  assert.match(label(s), /^Latest/);
  s = chatReducer(s, {type:'session.bound', payload:{liveSessionId:'a', title:'renamed'}});
  assert.match(label(s), /^Latest/);
  s = event(s, 'message.complete', {});
  s = event(s, 'session.info', {running:true});
  assert.match(label(s), /^Last-known/);
  s = event(s, 'session.info', {running:true, usage:{input:4}});
  assert.match(label(s), /^Latest/);
  s = event(s, 'message.complete', {});
  s = event(s, 'message.start');
  assert.match(label(s), /^Last-known/);
  s = chatReducer(s, {type:'usage.set', payload:{input:5}});
  assert.match(label(s), /^Latest/);
  const previous = s;
  s = chatReducer(s, {type:'session.switching', payload:{previousLiveSessionId:'a'}});
  assert.equal(s.usage, null);
  s = event(s, 'session.usage', {usage:{input:6}});
  assert.equal(s.usage, null);
  s = chatReducer(s, {type:'session.restore', payload:previous});
  assert.match(label(s), /^Last-known/);
  s = chatReducer(s, {type:'session.bound', payload:{liveSessionId:'b'}});
  assert.equal(s.usage, null);
  assert.equal(s.usageFresh, false);
  s = chatReducer(s, {type:'reset.session'});
  assert.equal(s.usageFresh, false);
  assert.match(selectUsagePresentation({input:1}, null, null, {connectionState:'open', running:true}).gatewayLabel, /^Last-known/);
});

test('usage presentation rejects malformed numeric values but preserves true zero', async () => {
  const { selectUsagePresentation: select } = await import('./sessionStats.js');
  for (const bad of [false, true, '', '  ', [], [0], {}, null, NaN, Infinity, -1, '-1', '0x10']) {
    const p = select({context_used:bad, context_max:100, context_percent:bad, input:bad, output:0}, null, null);
    assert.equal(p.contextUsed, null, String(bad));
    assert.equal(p.contextPercent, null, String(bad));
    assert.equal(p.input, null, String(bad));
    assert.equal(p.output, 0);
    assert.equal(select({context_max:bad, context_percent:0}, null, null).contextPercent, null);
  }
  for (const zero of [0, '0']) {
    const p = select({context_used:zero, context_max:'100', context_percent:zero, input:zero, output:0}, null, null);
    assert.equal(p.contextUsed, 0); assert.equal(p.contextPercent, 0); assert.equal(p.input, 0);
  }
  assert.equal(select({context_max:100, context_percent:101}, null, null).contextPercent, null);
});


it('rejects invalid mixed usage sources before computing presentation totals', async () => {
  const { selectUsagePresentation: select } = await import('./sessionStats.js');
  assert.equal(select({input:[12]}, {input_tokens:100}, {input:0}).input, 100);
  assert.equal(select({input:12}, {input_tokens:[100]}, {input:false}).input, 12);
  assert.equal(select({input:12}, {input_tokens:100}, {input:[2]}).input, 112);
  assert.equal(select({context_used:false, context_max:100, context_percent:false}, null, null).contextUsed, null);
  assert.equal(select({context_used:false, context_max:100, context_percent:false}, null, null).contextPercent, null);
});


it('renders structured tool result text safely in detail and preview', async () => {
  const { formatToolResult, summarizeToolResult } = await import('./transcriptGrouper.js');
  const tool = { name: 'terminal', result: { output: '/home/user/hermes-integration-lab/', exit_code: 0 } };
  assert.match(summarizeToolResult(tool), /home\/user/);
  assert.match(formatToolResult(tool), /\/home\/user\/hermes-integration-lab\//);
  assert.match(formatToolResult({result:['one',{output:'two'}]}), /two/);
  assert.match(formatToolResult({error:{message:'failed'},result:'ok'}), /failed/);
  assert.equal(formatToolResult({summary:'brief',result:'full'}), 'full');
  assert.equal(formatToolResult({summary:'brief',result:null}), 'brief');
  assert.match(summarizeToolResult({name:'read_file', result:{output:'actual'}}), /actual/);
  assert.equal(formatToolResult({result:null}), '');
  assert.equal(formatToolResult({result:'plain'}), 'plain');
});

it('name-only generating event does not fabricate a running tool call', () => {
  let s = createInitialChatState();
  s = chatReducer(s, { type:'user.message', payload:{text:'pwd'} });
  const event = (type,payload) => ({ type:'event', payload:{type,payload} });
  s = chatReducer(s,event('tool.generating',{name:'terminal'}));
  s = chatReducer(s,event('tool.start',{tool_id:'call-1',name:'terminal',args:{command:'pwd'}}));
  s = chatReducer(s,event('tool.complete',{tool_id:'call-1',name:'terminal',result:{output:'/home/user/hermes-integration-lab/'}}));
  assert.equal(s.tools.length, 1);
  assert.equal(s.tools[0].status, 'complete');
});


it('P2 tool completion preserves falsy JSON results', async () => {
  const { formatToolResult, summarizeToolResult } = await import('./transcriptGrouper.js');
  for (const value of [0, false]) {
    let state = createInitialChatState();
    state = chatReducer(state, { type: 'event', payload: { type: 'tool.complete', payload: { tool_id: 'p2', name: 'terminal', result: value } } });
    assert.equal(state.tools[0].result, value);
    assert.equal(formatToolResult(state.tools[0]), String(value));
    assert.equal(summarizeToolResult(state.tools[0]), String(value));
    const history = normalizeHistoryMessages([{role:'tool', tool_call_id:'h', content:value}]);
    assert.equal(toolsFromNormalizedHistory(history)[0].result, String(value));
  }
  const event = (payload) => ({type:'event', payload:{type:'tool.complete', payload:{tool_id:'priority', ...payload}}});
  assert.equal(chatReducer(createInitialChatState(), event({result_text:'', result:0, summary:'brief'})).tools[0].result, 0);
  assert.equal(chatReducer(createInitialChatState(), event({result_text:'full', result:false, summary:'brief'})).tools[0].result, 'full');
});

it('P2 formatter honors falsy results and meaningful fallback priority', async () => {
  const { formatToolResult } = await import('./transcriptGrouper.js');
  for (const value of [0, false]) assert.equal(formatToolResult({result:value, summary:'brief'}), String(value));
  assert.equal(formatToolResult({result:'', summary:'brief'}), 'brief');
  assert.equal(formatToolResult({error:'failed', result:0}), 'failed');
  assert.equal(formatToolResult({result:'plain'}), 'plain');
  assert.match(formatToolResult({result:{output:'object'}}), /object/);
  assert.match(formatToolResult({result:['array']}), /array/);
});

it('P2 cache percentage accepts only finite decimal values in range', async () => {
  const { selectUsagePresentation: select } = await import('./sessionStats.js');
  for (const bad of [150, -1, NaN, Infinity, 'invalid', '', null, false, '0x10']) {
    assert.equal(select({cache_hit_pct:bad}, null, null).cacheHitPct, null, String(bad));
    assert.equal(buildSessionStats({cache_hit_pct:bad}, null, null).cacheHitPct, null, String(bad));
  }
  for (const value of [0, 100, '0', '100', '55.5']) {
    assert.equal(select({cache_hit_pct:value}, null, null).cacheHitPct, Number(value));
    assert.equal(buildSessionStats({cache_hit_pct:value}, null, null).cacheHitPct, Number(value));
  }
  assert.equal(select({cache_hit_pct:150}, {input_tokens:10, cache_read_tokens:90}, null).cacheHitPct, 90);
});


describe('guarded canonical history refresh', () => {
  const rows = [{id: 1, role:'user', content:'hello'}, {id: 2, role:'assistant', content:'answer'}];
  const action = (overrides = {}) => ({type:'history.canonical', payload:{source:'rest', complete:true, liveSessionId:'live', storedSessionId:'stored', expectedActiveTurnId:'turn-a', messages:rows, ...overrides}});
  const idle = () => ({...createInitialChatState(), liveSessionId:'live', storedSessionId:'stored', activeTurnId:'turn-a', terminalTurn:true, connectionState:'open', model:'m', usage:{x:1}, statusText:'keep'});
  it('hydrates canonical rows without modifying unrelated state and ignores a late completion body', () => {
    const before=idle(); const hydrated=chatReducer(before,action());
    assert.deepEqual(hydrated.messages.map(m=>m.id),[1,2]);
    assert.ok(hydrated.messages.every(m=>!m.provisional));
    assert.equal(hydrated.model,'m'); assert.equal(hydrated.usage,before.usage); assert.equal(hydrated.statusText,'keep');
    const late=chatReducer(hydrated,{type:'event',payload:{type:'message.complete',session_id:'live',payload:{text:'late body'}}});
    assert.deepEqual(late.messages,hydrated.messages);
  });
  it('rejects changed bindings, turns, incomplete or malformed snapshots and active work', () => {
    const base=idle();
    for (const a of [action({source:'rpc'}),action({complete:false}),action({liveSessionId:'other'}),action({storedSessionId:'other'}),action({expectedActiveTurnId:'turn-b'}),action({messages:[{...rows[0],id:'1'}]}),action({messages:[rows[1],rows[0]]}),action({messages:[rows[0],rows[0]]}),action({messages:[{role:'user',content:'x'}]})]) assert.equal(chatReducer(base,a),base);
    for (const patch of [{running:true},{switching:true},{pendingPrompt:{id:'p'}},{approval:{id:'p'}},{clarify:{id:'p'}},{sudo:{id:'p'}},{secret:{id:'p'}},{messages:[{role:'assistant',streaming:true}]},{tools:[{status:'running'}]}]) {const state={...base,...patch}; assert.equal(chatReducer(state,action()),state);}
  });
  it('refuses a truncated or changed canonical prefix', () => {
    const hydrated=chatReducer(idle(),action());
    for(const messages of [[],[rows[0]],[{...rows[0],content:'edited'},rows[1]],[{...rows[0],id:3}]]) assert.equal(chatReducer(hydrated,action({messages})),hydrated);
  });
  it('drops an A snapshot after B starts, including B tools and prompts', () => {
    let s=idle(); s=chatReducer(s,{type:'event',payload:{type:'message.start',session_id:'live',payload:{}}});
    s=chatReducer(s,{type:'event',payload:{type:'tool.start',session_id:'live',payload:{tool_id:'b',name:'work'}}});
    const before={...s,pendingPrompt:{id:'new'}}; assert.notEqual(before.activeTurnId,'turn-a');
    assert.equal(chatReducer(before,action()),before);
  });
});


it('canonical receipt acknowledges only accepted snapshots and binds the current turn', () => {
  const rows = [{id:1,role:'user',content:'hello'}];
  const base = {...createInitialChatState(),liveSessionId:'live',storedSessionId:'stored',activeTurnId:'turn',terminalTurn:true,canonicalRefreshReceipt:{token:'old'}};
  const action = (extra={}) => ({type:'history.canonical',payload:{source:'rest',complete:true,messages:rows,liveSessionId:'live',storedSessionId:'stored',expectedActiveTurnId:'turn',commitToken:'new',...extra}});
  const accepted = chatReducer(base,action());
  assert.deepEqual(accepted.canonicalRefreshReceipt,{token:'new',liveSessionId:'live',storedSessionId:'stored',expectedActiveTurnId:'turn',mode:'adopted'});
  for (const state of [base,{...base,running:true},{...base,switching:true},{...base,pendingPrompt:{id:'p'}}]) {
    const rejected = chatReducer(state,action({expectedActiveTurnId:'wrong'}));
    assert.equal(rejected,state); assert.equal(rejected.canonicalRefreshReceipt.token,'old');
  }
  for (const state of [{...base,running:true},{...base,switching:true},{...base,pendingPrompt:{id:'p'}}]) assert.equal(chatReducer(state,action()),state);
  for (const token of [undefined,'', '  ',42]) {
    const result=chatReducer(base,action({commitToken:token}));
    assert.equal(result.messages.length,1); assert.equal(result.canonicalRefreshReceipt,null);
  }
});

it('keeps a requested voice turn ID on the submitted user and assistant messages', () => {
  let state = createInitialChatState();
  state = chatReducer(state, {
    type: 'user.message',
    payload: { text: 'What is the color?', turnId: 'voice-turn-1' },
  });
  state = chatReducer(state, { type: 'event', payload: { type: 'message.start', payload: {} } });
  state = chatReducer(state, { type: 'event', payload: { type: 'message.complete', payload: { text: 'Saffron' } } });
  assert.equal(state.messages.find((message) => message.role === 'user').turn_id, 'voice-turn-1');
  assert.equal(state.messages.find((message) => message.role === 'assistant').turn_id, 'voice-turn-1');
});

it('keeps the voice prompt identifiable when a delayed idle event changes the local turn ID', () => {
  let state = chatReducer(createInitialChatState(), {
    type: 'session.bound',
    payload: { liveSessionId: 'live', storedSessionId: 'stored' },
  });
  state = chatReducer(state, {
    type: 'user.message',
    payload: { id: 'voice-1', turnId: 'voice-turn-1', text: 'What is the color?' },
  });
  state = chatReducer(state, {
    type: 'event',
    payload: { type: 'session.info', session_id: 'live', payload: { running: false } },
  });
  state = chatReducer(state, {
    type: 'event',
    payload: { type: 'message.start', session_id: 'live', payload: {} },
  });
  assert.notEqual(state.activeTurnId, 'voice-turn-1');
  assert.equal(state.messages.find((message) => message.role === 'user').id, 'voice-1');
});

describe('reasoning ownership', () => {
  it('ignores stale acknowledgements and clears reasoning across session and model changes', () => {
    let state = chatReducer(createInitialChatState(), { type: 'session.bound', payload: { liveSessionId: 'one', reasoningEffort: 'high', reasoningWire: 'high' } });
    const stale = chatReducer(state, { type: 'reasoning.applied', payload: { sessionId: 'other', level: 'low' } });
    assert.strictEqual(stale, state);
    state = chatReducer(state, { type: 'reasoning.applied', payload: { sessionId: 'one', level: 'low' } });
    assert.equal(state.reasoningEffort, 'low');
    state = chatReducer(state, { type: 'model.applied', payload: { sessionId: 'one', model: 'other-model' } });
    assert.equal(state.reasoningEffort, null);
    state = chatReducer(state, { type: 'session.bound', payload: { liveSessionId: 'two' } });
    assert.equal(state.reasoningEffort, null);
  });
});

test('late progress from an earlier turn cannot modify the new turn', () => {
  const event = (type, payload = {}) => ({ type: 'event', payload: { type, session_id: 'live', payload } });
  let s = chatReducer(createInitialChatState(), { type: 'session.bound', payload: { liveSessionId: 'live' } });
  s = chatReducer(s, { type: 'user.message', payload: { text: 'first', turnId: 'first' } });
  s = chatReducer(s, event('tool.start', { tool_id: 'old', name: 'read' }));
  s = chatReducer(s, event('message.complete', { text: 'done' }));
  s = chatReducer(s, { type: 'user.message', payload: { text: 'second', turnId: 'second' } });
  const before = s;
  s = chatReducer(s, event('tool.progress', { tool_id: 'old', message: 'late' }));
  assert.strictEqual(s, before);
  s = chatReducer(s, event('tool.start', { tool_id: 'new', name: 'write' }));
  s = chatReducer(s, event('tool.progress', { tool_id: 'new', message: 'current' }));
  assert.equal(s.tools.find(t => t.tool_id === 'new').message, 'current');
});

it('does not retain a removed canonical row as live evidence on replacement', () => {
  const state = {...createInitialChatState(), messages:[{id:1,role:'user',content:'old'}], tools:[]};
  const next = chatReducer(state, {type:'history.loaded',payload:{messages:[{id:2,role:'user',content:'new'}],preserveActivity:true,preserveCurrentEvidence:true}});
  assert.deepEqual(next.messages.map(m=>m.id), [2]);
});
