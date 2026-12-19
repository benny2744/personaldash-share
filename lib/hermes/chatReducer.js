/**
 * Pure reducer for Hermes structured chat events.
 *
 * Keeps live gateway session IDs separate from durable stored session IDs and
 * reconciles tool cards by stable tool_id.
 */

/** @typedef {'idle'|'connecting'|'open'|'closed'|'error'} ConnectionState */

/**
 * @returns {import('./chatTypes.js').ChatState}
 */
export function createInitialChatState() {
  return {
    connectionState: 'idle',
    liveSessionId: null,
    storedSessionId: null,
    title: '',
    model: '',
    provider: '',
    reasoningEffort: null,
    reasoningWire: null,
    running: false,
    terminalTurn: false,
    interrupted: false,
    activeTurnId: null,
    messages: [],
    tools: [],
    // Subagent lifecycle children (metadata only: id/depth/goal/status/counters).
    // Never stores child output/thinking text and is never persisted to cache.
    delegations: [],
    activity: [],
    todos: [],
    artifacts: [],
    statusText: '',
    runStatus: null,
    lastTurnOutcome: null,
    taskStatusProfile: '',
    taskStatusFences: {},
    taskStatusSequence: 0,
    taskStatusActiveFence: null,
    freshChat: true,
    statusUncertain: false,
    hydrationUncertain: false,
    error: null,
    pendingPrompt: null,
    approval: null,
    clarify: null,
    sudo: null,
    secret: null,
    // Live gateway usage snapshot (session.usage ticks / message.complete).
    usage: null,
    // Live usage captured at resume; deltas above it count post-resume
    // activity on top of the cold REST row without double-counting history.
    usageBaseline: null,
    usageReceivedAt: null,
    usageFresh: false,
    // Cold REST row (/api/sessions/:id) — fills cost/totals for resumed or
    // ended sessions where no live agent ticker exists.
    coldStats: null,
    // True while a session switch (resume/create) is in flight: sends are
    // blocked and the composer is disabled until the new session binds.
    switching: false,
    // The live session being left by the in-flight switch. Its events stay
    // dropped until the new session binds (liveSessionId takes over guarding),
    // so a still-streaming previous session can never paint into the fresh
    // view during the bound-but-not-loaded window.
    switchingFromSessionId: null,
    // Live ids whose turn already ended during an in-flight switch. A resume
    // result must not mark one of these running again.
    seenTerminalLiveIds: [],
  };
}

function createTurnId() {
  return `turn-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function appendActivity(state, entry) {
  const next = [
    ...state.activity,
    {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      at: new Date().toISOString(),
      ...entry,
    },
  ];
  // Keep the dock bounded.
  return next.slice(-80);
}

// ── Subagent lifecycle (gateway `subagent.*` frames) ─────────────────────
// Identity fields come from the gateway's SubagentEventPayload contract; only
// metadata is kept (goal is bounded), never child text/thinking/output.
export const SUBAGENT_EVENT_TYPES = new Set([
  'subagent.spawn_requested', 'subagent.start', 'subagent.progress',
  'subagent.thinking', 'subagent.tool', 'subagent.complete',
]);

const SUBAGENT_TERMINAL_STATUS = {
  completed: 'completed', complete: 'completed', failed: 'failed',
  error: 'failed', stalled: 'failed', interrupted: 'interrupted',
  cancelled: 'interrupted',
};

const boundedLabel = (value, max) =>
  typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, max) : '';

function subagentKey(payload, fallbackIndex) {
  const id = boundedLabel(payload?.subagent_id, 128);
  if (id) return id;
  const delegation = boundedLabel(payload?.delegation_id, 128);
  if (delegation) return `${delegation}:${Number.isSafeInteger(payload?.task_index) ? payload.task_index : 0}`;
  return `child-${fallbackIndex}`;
}

function upsertDelegation(list, entry) {
  const next = Array.isArray(list) ? list.slice() : [];
  const index = next.findIndex((item) => item.id === entry.id);
  if (index === -1) next.push(entry);
  else next[index] = { ...next[index], ...entry };
  return next.slice(-48);
}

function subagentEntry(state, event) {
  const payload = event.payload || {};
  const existing = (state.delegations || []).find((item) => item.id === subagentKey(payload, 0)) || {};
  const id = existing.id || subagentKey(payload, (state.delegations || []).length);
  const terminal = event.type === 'subagent.complete';
  const goal = boundedLabel(payload.goal, 240) || existing.goal || '';
  const status = terminal
    ? SUBAGENT_TERMINAL_STATUS[String(payload.status || '').toLowerCase()] || 'unknown'
    : event.type === 'subagent.spawn_requested' && existing.status == null
      ? 'spawn_requested'
      : 'running';
  const toolName = boundedLabel(payload.tool_name, 80);
  return {
    id,
    goal,
    status,
    terminal,
    parent_id: boundedLabel(payload.parent_id, 128) || existing.parent_id || null,
    delegation_id: boundedLabel(payload.delegation_id, 128) || existing.delegation_id || null,
    child_session_id: boundedLabel(payload.child_session_id, 128) || existing.child_session_id || null,
    model: boundedLabel(payload.model, 80) || existing.model || '',
    depth: Number.isSafeInteger(payload.depth) ? payload.depth : existing.depth ?? null,
    task_index: Number.isSafeInteger(payload.task_index) ? payload.task_index : existing.task_index ?? null,
    task_count: Number.isSafeInteger(payload.task_count) ? payload.task_count : existing.task_count ?? null,
    tool_count: Number.isSafeInteger(payload.tool_count) && payload.tool_count >= 0
      ? Math.max(payload.tool_count, existing.tool_count || 0) : existing.tool_count || 0,
    last_tool: terminal ? existing.last_tool || '' : toolName || existing.last_tool || '',
    duration_s: Number.isFinite(payload.duration_seconds) ? payload.duration_seconds : existing.duration_s ?? null,
    turn_id: state.activeTurnId || existing.turn_id || null,
    firstSeenAt: existing.firstSeenAt || Date.now(),
    updatedAt: Date.now(),
  };
}

export function countPendingDelegations(delegations) {
  return (Array.isArray(delegations) ? delegations : []).filter((item) => !item.terminal).length;
}

// subagent.list rows: the live gateway registry is authoritative for what is
// still running; terminal children observed by events stay for the trace.
function hydratedDelegation(id, row, existing = {}) {
  const payload = row || {};
  const status = SUBAGENT_TERMINAL_STATUS[String(payload.status || '').toLowerCase()];
  return {
    id,
    goal: boundedLabel(payload.goal, 240) || existing.goal || '',
    status: status || 'running',
    terminal: Boolean(status),
    parent_id: boundedLabel(payload.parent_id, 128) || existing.parent_id || null,
    delegation_id: boundedLabel(payload.delegation_id, 128) || existing.delegation_id || null,
    child_session_id: boundedLabel(payload.child_session_id, 128) || existing.child_session_id || null,
    model: boundedLabel(payload.model, 80) || existing.model || '',
    depth: Number.isSafeInteger(payload.depth) ? payload.depth : existing.depth ?? null,
    task_index: Number.isSafeInteger(payload.task_index) ? payload.task_index : existing.task_index ?? null,
    task_count: Number.isSafeInteger(payload.task_count) ? payload.task_count : existing.task_count ?? null,
    tool_count: Number.isSafeInteger(payload.tool_count) && payload.tool_count >= 0
      ? Math.max(payload.tool_count, existing.tool_count || 0) : existing.tool_count || 0,
    last_tool: boundedLabel(payload.last_tool, 80) || existing.last_tool || '',
    duration_s: existing.duration_s ?? null,
    turn_id: existing.turn_id || null,
    firstSeenAt: existing.firstSeenAt || Date.now(),
    updatedAt: Date.now(),
  };
}

function upsertTool(tools, tool) {
  const index = tools.findIndex((item) => item.tool_id === tool.tool_id);
  if (index === -1) return [...tools, { ...tool, name: tool.name || 'tool' }];
  const copy = tools.slice();
  const present = Object.fromEntries(Object.entries(tool).filter(([, value]) => value !== undefined));
  copy[index] = { ...copy[index], ...present };
  return copy;
}

function findStreamingAssistant(messages, turnId) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message.role === 'assistant' && message.streaming && message.turn_id === turnId) return i;
  }
  return -1;
}

function ensureStreamingAssistant(messages, turnId = null) {
  const index = findStreamingAssistant(messages, turnId);
  if (index !== -1) {
    return { messages, index };
  }
  const next = [
    ...messages,
    {
      id: `assistant-${Date.now()}`,
      role: 'assistant',
      content: '',
      reasoning: '',
      streaming: true,
      interrupted: false,
      provisional: true,
      turn_id: turnId,
      timestamp: new Date().toISOString(),
    },
  ];
  return { messages: next, index: next.length - 1 };
}

function extractArtifactsFromTool(tool) {
  const artifacts = [];
  const candidates = [
    tool.result,
    tool.summary,
    tool.args_text,
    typeof tool.args === 'string' ? tool.args : JSON.stringify(tool.args || ''),
  ]
    .filter(Boolean)
    .join('\n');

  // Prefer explicit path-like references from write/edit style tools.
  const pathMatches = candidates.match(
    /(?:^|[\s"'`(=])((?:\/|[A-Za-z]:\\|\.\/)[^\s"'`)]+\.[A-Za-z0-9]{1,12})/g,
  );
  if (pathMatches) {
    for (const raw of pathMatches) {
      const path = raw.replace(/^[("'=\s]+/, '').replace(/[)"'`]+$/, '');
      if (path) {
        artifacts.push({
          path,
          tool_id: tool.tool_id,
          name: tool.name,
          at: new Date().toISOString(),
        });
      }
    }
  }

  if (
    tool.inline_diff &&
    typeof tool.inline_diff === 'object' &&
    tool.inline_diff.path
  ) {
    artifacts.push({
      path: String(tool.inline_diff.path),
      tool_id: tool.tool_id,
      name: tool.name,
      at: new Date().toISOString(),
      kind: 'diff',
    });
  }

  return artifacts;
}

function mergeArtifacts(existing, incoming) {
  const seen = new Set(existing.map((item) => item.path));
  const next = existing.slice();
  for (const item of incoming) {
    if (!item.path || seen.has(item.path)) continue;
    seen.add(item.path);
    next.push(item);
  }
  return next.slice(-50);
}

/**
 * Coerce REST (`content`) or gateway display (`text` / tool `context`) payloads.
 * @param {unknown} value
 */
function coerceHistoryText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part?.text) return part.text;
        if (part?.type === 'image_url') return '[image]';
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (value != null && typeof value === 'object') {
    if (typeof value.text === 'string') return value.text;
    if (typeof value.content === 'string') return value.content;
  }
  if (value != null) return String(value);
  return '';
}

/**
 * Prefer the first non-empty reasoning variant from REST or gateway rows.
 * @param {object} message
 */
function extractHistoryReasoning(message) {
  for (const key of [
    'reasoning',
    'reasoning_content',
    'reasoning_details',
    'codex_reasoning_items',
  ]) {
    const value = message?.[key];
    if (typeof value === 'string' && value.trim()) return value;
    if (Array.isArray(value) && value.length) {
      return value
        .map((part) => {
          if (typeof part === 'string') return part;
          if (part?.text) return part.text;
          try {
            return JSON.stringify(part);
          } catch {
            return '';
          }
        })
        .filter(Boolean)
        .join('\n');
    }
    if (value && typeof value === 'object') {
      try {
        return JSON.stringify(value);
      } catch {
        // keep looking
      }
    }
  }
  return '';
}

// REST history can retain the model-facing Hermes skill envelope. The
// WebSocket resume path normally already supplies the short invocation.
function skillInvocation(content) {
  const header = /^\[IMPORTANT: The user has invoked the "([^"\n]+)"([^\n]*)/.exec(content);
  if (!header) return content;
  const bundled = header[2].includes(' skill bundle,');
  if (!bundled && !header[2].includes('The full skill content is loaded below.]')) return content;
  const name = header[1].startsWith('/') ? header[1] : `/${header[1]}`;
  const marker = bundled ? '\nUser instruction: ' : 'The user has provided the following instruction alongside the skill invocation: ';
  const start = bundled ? content.indexOf(marker) : content.lastIndexOf(marker);
  if (start < 0) return name;
  const tail = content.slice(start + marker.length);
  const end = bundled ? '\n\n[Loaded as part of the ' : '\n\n[Runtime note:';
  const instruction = tail.split(end, 1)[0].trim();
  return instruction ? `${name} ${instruction}` : name;
}

/**
 * Normalize a single history message body/content.
 * Accepts REST `{content}` and gateway `{text}` / tool `{name,context}` shapes.
 * @param {object} message
 * @param {number} index
 */
function normalizeHistoryMessage(message, index) {
  const role = message.role || 'assistant';
  // Gateway session.resume projects display rows as `{ role, text }`.
  // REST /api/sessions/:id/messages uses `{ role, content }`.
  let content = coerceHistoryText(message.content);
  if (!content) content = coerceHistoryText(message.text);
  if (role === 'user') content = skillInvocation(content);
  // Gateway tool rows expose args as `context` and often omit result text.
  if (!content && role === 'tool') {
    content = coerceHistoryText(message.context);
  }

  return {
    id: message.id || message.tool_call_id || `hist-${index}`,
    role,
    content,
    reasoning: extractHistoryReasoning(message),
    tool_name: message.tool_name || message.name,
    tool_call_id: message.tool_call_id,
    tool_calls: message.tool_calls,
    streaming: false,
    interrupted: false,
    provisional: false,
    timestamp: message.timestamp || message.created_at || null,
  };
}

/**
 * Normalize REST / RPC history messages into transcript rows with turn_ids.
 * @param {Array<object>} rawMessages
 */
export function normalizeHistoryMessages(rawMessages = []) {
  let turnId = null;
  return rawMessages.map((message, index) => {
    const normalized = normalizeHistoryMessage(message, index);
    if (normalized.role === 'user') {
      turnId = createTurnId();
    } else if (!turnId) {
      turnId = createTurnId();
    }
    return { ...normalized, turn_id: turnId };
  });
}

/**
 * Build history-derived tool cards from role:tool rows.
 * @param {Array<object>} normalizedMessages
 */
export function toolsFromNormalizedHistory(normalizedMessages = []) {
  /** @type {object[]} */
  const tools = [];
  for (const message of normalizedMessages) {
    if (message.role !== 'tool') continue;
    const toolId = message.tool_call_id || message.id;
    if (!toolId) continue;
    tools.push({
      tool_id: toolId,
      name: message.tool_name || 'tool',
      status: 'complete',
      result: message.content,
      turn_id: message.turn_id || null,
      from_history: true,
    });
  }
  return tools;
}

/**
 * Normalize a `clarify.request` payload (live event or resume replay) into UI
 * state. Single-question payloads keep the historical top-level shape;
 * batch payloads (`questions: [{qid, question, choices, multi_select}]`) get
 * a normalized `questions` array with per-question answer tracking.
 * @param {object} payload
 */
/**
 * Apply server-accepted per-question answers (batch-clarify replay) onto a
 * normalized clarify prompt.
 */
function applyLockedAnswers(clarify, answers) {
  if (!clarify?.batch || !answers || typeof answers !== 'object') {
    return clarify;
  }
  return {
    ...clarify,
    questions: clarify.questions.map((question) =>
      answers[question.qid] != null
        ? { ...question, answered: true, answer: String(answers[question.qid]) }
        : question,
    ),
  };
}

export function normalizeClarifyPrompt(payload = {}) {
  if (Array.isArray(payload.questions) && payload.questions.length > 0) {
    return {
      kind: 'clarify',
      batch: true,
      request_id: payload.request_id,
      questions: payload.questions.map((question, index) => ({
        qid: String(question?.qid ?? `q${index}`),
        question:
          typeof question?.question === 'string' ? question.question : '',
        choices: Array.isArray(question?.choices)
          ? question.choices.map((choice) => String(choice))
          : [],
        multi_select: Boolean(question?.multi_select),
        answered: false,
        answer: '',
      })),
    };
  }
  return {
    kind: 'clarify',
    batch: false,
    request_id: payload.request_id,
    question: typeof payload.question === 'string' ? payload.question : '',
    choices: Array.isArray(payload.choices)
      ? payload.choices.map((choice) => String(choice))
      : [],
    multi_select: Boolean(payload.multi_select),
  };
}

/**
 * @param {ReturnType<typeof createInitialChatState>} state
 * @param {{ type: string, payload?: any }} action
 */
export function chatReducer(state, action) {
  // Reject stale disconnect restoration before deriving terminal/fence fields.
  if (action.type === 'mark.interrupted' && action.payload?.onlyIfUnsettled &&
      (state.running || state.terminalTurn || state.lastTurnOutcome)) return state;
  let next = reduceChatState(state, action);
  if (next === state) return state;
  const event = action.type === 'event' ? action.payload : null;
  const type = event?.type;
  const payload = event?.payload || {};
  const kind = String(payload.kind || '').toLowerCase();
  // A receipt is fresh only within the current open connection and turn.
  // reduceChatState has already rejected stale-session events.
  const startsFreshTurn = action.type === 'user.message' ||
    (type === 'message.start' && (!state.running || state.terminalTurn)) ||
    (type === 'session.info' && payload.running === true && (!state.running || state.terminalTurn));
  const receipt = action.type === 'usage.set' ? action.payload :
    (['session.info', 'session.usage', 'message.complete'].includes(type) ? payload.usage : null);
  if (receipt) next = { ...next, usageFresh: next.connectionState === 'open' };
  else if (startsFreshTurn || (action.type === 'connection' && action.payload !== 'open'))
    next = { ...next, usageFresh: false };
  if (action.type === 'history.loaded') next = { ...next, freshChat: action.payload?.fresh === true ? 'created' : false };
  else if ((action.type === 'session.bound' && state.liveSessionId !== next.liveSessionId) || startsFreshTurn || type === 'message.start' || type === 'session.info' && payload.running === true) next = { ...next, freshChat: false };
  const terminal = type === 'message.complete' || type === 'error' ||
    action.type === 'mark.interrupted' ||
    (type === 'session.info' && payload.running === false);
  const startsTurn = action.type === 'user.message' || type === 'message.start' ||
    (type === 'session.info' && payload.running === true);
  if (terminal || startsTurn) next = { ...next, terminalTurn: terminal };
  // Only accepted live terminal events establish an outcome; history/idle do not.
  if ((action.type === 'history.loaded' && !action.payload?.preserveActivity) || (action.type === 'session.bound' && state.liveSessionId !== next.liveSessionId) || startsFreshTurn) {
    next = { ...next, lastTurnOutcome: null };
  } else if (action.type === 'mark.interrupted') {
    next = { ...next, lastTurnOutcome: 'interrupted' };
  } else if (type === 'error') {
    next = { ...next, lastTurnOutcome: 'failed' };
  } else if (type === 'message.complete' && (state.running || state.activeTurnId) && !state.lastTurnOutcome) {
    const status = String(payload.status || '').toLowerCase();
    next = { ...next, lastTurnOutcome: status === 'interrupted' ? 'interrupted' :
      ['error', 'failed', 'failure'].includes(status) ? 'failed' :
      (['complete', 'completed', 'success', 'done'].includes(status)) ? 'complete' : null };
  }
  // A locally accepted turn invalidates the previous persistent run immediately,
  // including between message completion and the next collector poll. Keep these
  // fences across navigation; history or a failed switch cannot resurrect green.
  const profile = action.type === 'reset.session' && typeof action.payload?.profile === 'string'
    ? action.payload.profile : state.taskStatusProfile || '';
  let fences = state.taskStatusFences || {};
  let sequence = state.taskStatusSequence || 0;
  let activeFence = next.taskStatusActiveFence ?? state.taskStatusActiveFence;
  if (action.type === 'reset.session' || action.type === 'session.switching') activeFence = null;
  if (action.type === 'session.bound' && action.payload?.running === false) {
    const boundOwner = action.payload.storedSessionId || action.payload.liveSessionId;
    const boundKey = boundOwner ? JSON.stringify([profile, boundOwner]) : null;
    if (boundKey && fences[boundKey]?.running && !fences[boundKey]?.outcome) {
      fences = { ...fences };
      delete fences[boundKey];
      if (activeFence === boundKey) activeFence = null;
    }
  }
  const owner = next.storedSessionId || next.liveSessionId;
  if (startsFreshTurn && owner) {
    activeFence = JSON.stringify([profile, owner]);
    fences = { ...fences, [activeFence]: { rootId: null, running: true, outcome: null, generation: ++sequence } };
  }
  if (type === 'message.start' && owner) {
    activeFence ||= JSON.stringify([profile, owner]);
    const rootId = typeof payload.task_status_run_id === 'string' && /^[0-9a-f]{32}$/.test(payload.task_status_run_id)
      ? payload.task_status_run_id : null;
    fences = { ...fences, [activeFence]: { ...fences[activeFence], rootId, running: true, outcome: null, generation: sequence } };
  } else if (terminal && activeFence && fences[activeFence]) {
    fences = { ...fences, [activeFence]: { ...fences[activeFence], running: next.running, outcome: next.lastTurnOutcome } };
  } else if (action.type === 'connection' && action.payload !== 'open' && activeFence && fences[activeFence]) {
    fences = { ...fences, [activeFence]: { ...fences[activeFence], running: false } };
  }
  next = { ...next, taskStatusProfile: profile, taskStatusFences: fences,
    taskStatusSequence: sequence, taskStatusActiveFence: activeFence };
  if (action.type === 'connection' && action.payload !== 'open') next = { ...next, statusUncertain: true };
  else if (type === 'session.info' || (action.type === 'connection' && action.payload === 'open' && !state.liveSessionId && !state.storedSessionId)) next = { ...next, statusUncertain: false };
  const preserveCompaction = state.runStatus?.kind === 'compacting' &&
    (type === 'message.complete' || type === 'session.info');
  const clear = (action.type === 'history.loaded' && !action.payload?.preserveActivity) || action.type === 'mark.interrupted' ||
    (action.type === 'session.bound' && state.liveSessionId !== next.liveSessionId && action.payload?.running !== true) ||
    (action.type === 'connection' && action.payload !== 'open') ||
    (action.type === 'user.refused' && !next.running) || (terminal && !preserveCompaction) ||
    (type === 'status.update' && (kind === 'ready' || kind === 'compacted'));
  if (clear) return { ...next, runStatus: null, statusText: '' };
  const compacting = type === 'status.update' && (kind === 'compacting' || kind === 'compressing');
  const work = (action.type === 'session.bound' && action.payload?.running === true) || action.type === 'user.message' || type === 'message.start' ||
    (['message.delta', 'message.interim', 'thinking.delta', 'reasoning.delta'].includes(type) && payload.text) ||
    (next.running && (['tool.start', 'tool.progress', 'tool.generating', 'tool.complete', 'todo.updated'].includes(type) || SUBAGENT_EVENT_TYPES.has(type))) ||
    (type === 'status.update' && kind !== 'heartbeat' && next.running) ||
    (type === 'session.info' && next.running && !state.runStatus);
  if (compacting || work) {
    const now = Date.now();
    return { ...next, ...(action.type === 'user.message' ? { statusText: '' } : {}), runStatus: {
      kind: compacting || state.runStatus?.kind === 'compacting' ? 'compacting' : 'working',
      startedAt: action.type === 'user.message' ? now : state.runStatus?.startedAt ?? now,
      lastProgressAt: now,
    } };
  }
  if (type === 'status.update' && kind === 'heartbeat') return { ...next, statusText: state.statusText };
  return next;
}

function reduceChatState(state, action) {
  switch (action.type) {
    case 'connection': {
      return {
        ...state,
        connectionState: action.payload,
        error:
          action.payload === 'error'
            ? state.error || 'Connection error'
            : action.payload === 'open'
              ? null
              : state.error,
        activity:
          action.payload === 'closed' || action.payload === 'error'
            ? appendActivity(state, {
                kind: 'connection',
                text:
                  action.payload === 'error'
                    ? 'Gateway connection failed'
                    : 'Gateway disconnected — reconnecting…',
                level: action.payload === 'error' ? 'error' : 'warning',
              })
            : action.payload === 'open'
              ? appendActivity(state, {
                  kind: 'connection',
                  text: 'Gateway connected',
                  level: 'info',
                })
              : state.activity,
      };
    }

    case 'reasoning.applied': {
      if (action.payload.sessionId !== state.liveSessionId) return state;
      return { ...state, reasoningEffort: action.payload.level,
        reasoningWire: state.reasoningEffort === action.payload.level ? state.reasoningWire : null };
    }

    case 'model.applied': {
      const { sessionId, model, provider } = action.payload;
      if (sessionId !== state.liveSessionId) return state;
      return { ...state, model, provider: provider || state.provider, ...(state.model === model && (!provider || state.provider === provider) ? {} : { reasoningEffort: null, reasoningWire: null }) };
    }

    case 'session.bound': {
      const incomingLive = action.payload.liveSessionId || null;
      const sessionChanged = Boolean(incomingLive) && incomingLive !== state.liveSessionId;
      const sawTerminal = Boolean(incomingLive) && (state.seenTerminalLiveIds || []).includes(incomingLive);
      const running = typeof action.payload.running === 'boolean'
        ? (sawTerminal ? false : action.payload.running)
        : undefined;
      return {
        ...state,
        liveSessionId: incomingLive,
        storedSessionId:
          action.payload.storedSessionId ||
          action.payload.liveSessionId ||
          null,
        title: action.payload.title || state.title,
        model: action.payload.model || state.model,
        provider: action.payload.provider || (sessionChanged ? '' : state.provider),
        reasoningEffort: typeof action.payload.reasoningEffort === 'string' ? action.payload.reasoningEffort : (sessionChanged ? null : state.reasoningEffort),
        reasoningWire: typeof action.payload.reasoningWire === 'string' ? action.payload.reasoningWire : (sessionChanged ? null : state.reasoningWire),
        ...(typeof running === 'boolean' ? { running, statusUncertain: false } : {}),
        ...(sessionChanged ? { terminalTurn: sawTerminal } : {}),
        seenTerminalLiveIds: sessionChanged ? [] : state.seenTerminalLiveIds,
        interrupted: false,
        error: null,
        // The switch completed: the live session id now guards stale events.
        switching: false,
        switchingFromSessionId: null,
        // Fresh live session: stale usage from the previous session is gone.
        ...(sessionChanged
          ? { usage: null, usageBaseline: null, usageReceivedAt: null, usageFresh: false, coldStats: null, delegations: [] }
          : {}),
      };
    }

    case 'history.canonical': {
      // The caller must supply a complete authoritative REST snapshot captured
      // for these exact bindings and turn. Re-check after React queues actions.
      const p = action.payload;
      if (!p || p.source !== 'rest' || p.complete !== true ||
          !state.liveSessionId || !state.storedSessionId ||
          p.liveSessionId !== state.liveSessionId || p.storedSessionId !== state.storedSessionId ||
          !Object.hasOwn(p, 'expectedActiveTurnId') || p.expectedActiveTurnId !== state.activeTurnId ||
          state.running || state.switching || state.pendingPrompt || state.approval ||
          state.clarify || state.sudo || state.secret ||
          state.messages.some((m) => m.streaming) ||
          state.tools.some((t) => t.status !== 'complete' && t.status !== 'error') ||
          !Array.isArray(p.messages)) return state;
      let previousId = 0;
      for (const row of p.messages) {
        if (!row || typeof row !== 'object' || !Number.isSafeInteger(row.id) ||
            row.id <= previousId || typeof row.role !== 'string' || !row.role ||
            !Object.hasOwn(row, 'content')) return state;
        previousId = row.id;
      }
      const messages = normalizeHistoryMessages(p.messages);
      // Every already-known canonical row must remain the same prefix. Never
      // infer identity by text/tool name or accept a truncated REST response.
      const known = state.messages.filter((m) => !m.provisional && Number.isSafeInteger(m.id));
      if (known.length > messages.length || known.some((m, i) => {
        const n = messages[i];
        return m.id !== n.id || m.role !== n.role || m.content !== n.content ||
          m.reasoning !== n.reasoning || m.tool_call_id !== n.tool_call_id ||
          m.tool_name !== n.tool_name || JSON.stringify(m.tool_calls) !== JSON.stringify(n.tool_calls);
      })) return state;
      // WebSocket output has no reliable backend row identity. A validated raw
      // snapshot may be cached, but must not erase or seal observed output.
      const cacheOnly = state.messages.some((m) => m.provisional) || state.tools.length > 0;
      return { ...state, ...(cacheOnly ? {} : { messages, tools: toolsFromNormalizedHistory(messages),
        canonicalTerminalTurnId: state.terminalTurn ? state.activeTurnId : null }),
        canonicalRefreshReceipt: typeof p.commitToken === 'string' && p.commitToken.trim()
          ? { token: p.commitToken, liveSessionId: state.liveSessionId,
            storedSessionId: state.storedSessionId, expectedActiveTurnId: state.activeTurnId, mode: cacheOnly ? 'cache-only' : 'adopted' }
          : null };
    }

    case 'history.loaded': {
      let messages = normalizeHistoryMessages(action.payload.messages || []);
      if (action.payload.provisional) {
        messages = messages.map((message) => ({
          ...message,
          provisional: true,
        }));
      }
      const pending = action.payload.pendingEvidence;
      const hasCanonicalBase = messages.some(row => !row.provisional && Number.isSafeInteger(row.id));
      const canonicalTools = toolsFromNormalizedHistory(messages);
      // A history response has no reliable correlation with locally projected
      // rows. Retain those rows by their client IDs, including events folded
      // after binding, instead of guessing identity from message text.
      const sources = [pending, action.payload.preserveCurrentEvidence ? state : null].filter(Boolean);
      const byId = new Map(messages.map((row, index) => [row.id, index]));
      const tools = [...canonicalTools];
      for (const source of sources) {
        for (const row of source.messages) {
          if (!row.provisional) continue;
          const observed = row.provisional && (hasCanonicalBase || source === pending)
            ? { ...row, recovery: true } : row;
          if (byId.has(row.id)) {
            if (row.provisional) messages[byId.get(row.id)] = observed;
          } else {
            byId.set(row.id, messages.length);
            messages.push(observed);
          }
        }
        for (const tool of source.tools) {
          const index = tools.findIndex(item => item.tool_id === tool.tool_id);
          if (index < 0) tools.push(tool);
          else if (!tool.from_history) tools[index] = tool;
        }
      }
      return {
        ...state,
        messages,
        tools,
        activeTurnId: state.activeTurnId || (state.running ? pending?.activeTurnId : null) || null,
        hydrationUncertain: Boolean(action.payload.hydrationUncertain),
        // A session-changing history reload must not carry another session's
        // children; a same-session preserveActivity rehydration keeps them.
        delegations: action.payload.preserveActivity ? state.delegations : [],
        ...(action.payload.preserveActivity ? {} : { activeTurnId: null, running: false, interrupted: false }),
        ...(action.payload.preserveCurrentEvidence ? {} : { pendingPrompt: null, approval: null, clarify: null, sudo: null, secret: null }),
        title: action.payload.title || state.title,
        storedSessionId:
          action.payload.storedSessionId || state.storedSessionId,
        // Transcript is on screen; sends resume. `switchingFromSessionId`
        // intentionally persists until session.bound so the previous
        // session's live events stay suppressed across the whole switch.
        switching: false,
      };
    }

    case 'user.message': {
      const turnId = action.payload.turnId || createTurnId();
      return {
        ...state,
        running: true,
        interrupted: false,
        error: null,
        activeTurnId: turnId,
        messages: [
          ...state.messages,
          {
            id: action.payload.id || `user-${Date.now()}`,
            role: 'user',
            content: action.payload.text,
            streaming: false,
            interrupted: false,
            provisional: true,
            turn_id: turnId,
            timestamp: new Date().toISOString(),
            attachments: action.payload.attachments || [],
          },
        ],
        activity: appendActivity(state, {
          kind: 'prompt',
          text: 'Prompt submitted',
          level: 'info',
        }),
      };
    }

    case 'user.uncertain': {
      const row = state.messages.find((message) => message.id === action.payload.id);
      if (!row || state.activeTurnId !== row.turn_id) return state;
      return { ...state, running: false, statusUncertain: true,
        messages: state.messages.map((message) => message.turn_id === row.turn_id && message.streaming
          ? { ...message, streaming: false } : message) };
    }

    case 'user.refused': {
      const row = state.messages.find((message) => message.id === action.payload.id && message.provisional);
      if (!row || state.messages.some((message) => message.role === 'assistant' && message.turn_id === row.turn_id) ||
          state.tools.some((tool) => tool.turn_id === row.turn_id)) return state;
      return {
        ...state,
        messages: state.messages.filter((message) => message.id !== row.id),
        running: state.activeTurnId === row.turn_id ? false : state.running,
        activeTurnId: state.activeTurnId === row.turn_id ? null : state.activeTurnId,
      };
    }

    case 'event': {
      return reduceGatewayEvent(state, action.payload);
    }

    case 'mark.interrupted': {
      if (action.payload?.onlyIfUnsettled && (state.running || state.terminalTurn || state.lastTurnOutcome)) return state;
      const messages = state.messages.map((message) =>
        message.streaming
          ? { ...message, streaming: false, interrupted: true }
          : message,
      );
      return {
        ...state,
        running: false,
        interrupted: true,
        messages,
        activity: appendActivity(state, {
          kind: 'status',
          text: 'Turn interrupted by disconnect — history rehydrated without event replay',
          level: 'warning',
        }),
      };
    }

    case 'delegations.hydrate': {
      const { liveSessionId, baseline, subagents } = action.payload || {};
      if (!liveSessionId || liveSessionId !== state.liveSessionId || state.switching ||
          state.connectionState !== 'open' || !Array.isArray(baseline) || !Array.isArray(subagents)) return state;

      // Events replace only the affected child object. Compare with the
      // request-time registry so a late snapshot cannot undo those events.
      const current = new Map((state.delegations || []).map(child => [child.id, child]));
      const original = new Map(baseline.map(child => [child.id, child]));
      const merged = new Map();
      for (const child of current.values()) {
        if (child.terminal || child !== original.get(child.id)) merged.set(child.id, child);
      }
      for (const [index, row] of subagents.entries()) {
        const id = subagentKey(row, index);
        const child = current.get(id);
        if (child !== original.get(id) || child?.terminal) continue;
        merged.set(id, hydratedDelegation(id, row, child));
      }
      const delegations = [...merged.values()].sort((a, b) => a.firstSeenAt - b.firstSeenAt).slice(-48);
      return { ...state, delegations };
    }

    case 'clear.prompt': {
      return {
        ...state,
        approval: null,
        clarify: null,
        sudo: null,
        secret: null,
        pendingPrompt: null,
      };
    }

    case 'clarify.answer': {
      const questionId = String(action.payload?.questionId ?? '');
      if (!state.clarify?.batch || !questionId) return state;
      return {
        ...state,
        clarify: {
          ...state.clarify,
          questions: state.clarify.questions.map((question) =>
            question.qid === questionId
              ? {
                  ...question,
                  answered: true,
                  answer: String(action.payload?.answer ?? ''),
                }
              : question,
          ),
        },
      };
    }

    case 'prompt.pending': {
      // Rehydrate prompts a detached client missed: `session.resume` replays
      // `pending_approval` / `pending_clarify` so the agent is never left
      // parked with no visible card.
      const { approval, clarify } = action.payload || {};
      const nextApproval = approval
        ? {
            choices: ['once', 'session', 'always', 'deny'],
            ...approval,
            kind: 'approval',
          }
        : null;
      let nextClarify = null;
      if (clarify) {
        nextClarify = applyLockedAnswers(
          normalizeClarifyPrompt(clarify),
          clarify.answers,
        );
      }
      return {
        ...state,
        approval: state.approval || nextApproval,
        clarify: state.clarify || nextClarify,
      };
    }

    // A protocol-v7 server→client request (`srq-*` frame) for a blocking
    // prompt. The card reuses the exact shapes the UI already renders; the
    // answer goes back over the same request frame (handled in the hook), so
    // the only reducer responsibility is stashing `srq_id` for cancellation
    // matching. The hook guarantees the params' session_id matches the live
    // session before dispatching this action.
    case 'serverRequest.prompt': {
      const request = action.payload?.request || {};
      const { id, method, params = {} } = request;
      if (action.payload?.snapshot && state[method]) return state;
      const body = { ...params };
      delete body.session_id;
      switch (method) {
        case 'approval': {
          return {
            ...state,
            approval: {
              choices: ['once', 'session', 'always', 'deny'],
              ...body,
              kind: 'approval',
              srq_id: id,
            },
            activity: appendActivity(state, {
              kind: 'approval',
              text: 'Approval required',
              level: 'warning',
            }),
          };
        }
        case 'clarify': {
          const nextClarify = applyLockedAnswers(
            normalizeClarifyPrompt({ ...body, request_id: body.request_id || id }),
            body.answers,
          );
          return {
            ...state,
            clarify: { ...nextClarify, srq_id: id },
            activity: appendActivity(state, {
              kind: 'clarify',
              text: 'Clarification requested',
              level: 'warning',
            }),
          };
        }
        case 'sudo': {
          return {
            ...state,
            sudo: {
              request_id: body.request_id || id,
              prompt:
                body.prompt ||
                (body.command
                  ? `sudo password for: ${body.command}`
                  : 'Password required'),
              ...body,
              srq_id: id,
            },
          };
        }
        case 'secret': {
          return {
            ...state,
            secret: {
              request_id: body.request_id || id,
              prompt: body.prompt || 'Secret required',
              ...body,
              srq_id: id,
            },
          };
        }
        default:
          return state;
      }
    }

    case 'usage.set': {
      return { ...state, ...foldUsage(state, action.payload || null) };
    }

    case 'usage.baseline':
      return { ...state, usageBaseline: action.payload || null };

    case 'stats.cold':
      return { ...state, coldStats: action.payload || null };

    case 'reset.session': {
      return {
        ...createInitialChatState(),
        connectionState: state.connectionState,
      };
    }

    case 'session.restore': {
      return { ...action.payload, usageFresh: false, connectionState: state.connectionState, switching: false, switchingFromSessionId: null };
    }

    case 'session.switching': {
      // A resume/create is in flight: drop the previous session's transcript
      // and transient state up front so nothing from it can render or be sent
      // while the switch resolves (the warm-cache read repaints within a
      // tick). Keeps the connection alive; `switchingFromSessionId` holds the
      // stale-event guard until the new session binds.
      return {
        ...createInitialChatState(),
        connectionState: state.connectionState,
        switching: true,
        statusUncertain: action.payload?.reconnect ? state.statusUncertain : false,
        switchingFromSessionId:
          action.payload?.previousLiveSessionId || null,
      };
    }

    default:
      return state;
  }
}

/**
 * Fold a new usage snapshot into state. If the snapshot's total dropped below
 * the resume baseline, the agent re-attached with fresh counters — rebase so
 * deltas count the new epoch instead of clamping to zero forever.
 */
function foldUsage(state, usage) {
  if (!usage) {
    return { usage: state.usage, usageBaseline: state.usageBaseline };
  }
  const baseline = state.usageBaseline;
  const rebased =
    baseline && (Number(usage.total) || 0) < (Number(baseline.total) || 0);
  return {
    usage,
    usageReceivedAt: Date.now(),
    usageBaseline: rebased ? usage : baseline,
  };
}

function reduceGatewayEvent(state, event) {
  if (!event?.type) return state;

  // Ignore stale events from a previous live session after switch/reconnect.
  // Until the new session binds, every session-scoped event is foreign: the
  // target id is not known yet, so none of them may paint. A terminal event
  // is remembered by live id so a later resume cannot force that turn running.
  if (event.session_id && !state.liveSessionId && state.switchingFromSessionId) {
    const terminal = event.type === 'message.complete' || event.type === 'error' ||
      (event.type === 'session.info' && event.payload?.running === false);
    if (!terminal) return state;
    const seen = state.seenTerminalLiveIds || [];
    if (seen.includes(event.session_id)) return state;
    return { ...state, seenTerminalLiveIds: [...seen, event.session_id] };
  }
  if (
    event.session_id &&
    state.liveSessionId &&
    event.session_id !== state.liveSessionId
  ) {
    return state;
  }

  // A terminal turn cannot be reopened by delayed chunks or tool activity.
  // Explicit turn-start signals clear the marker in the outer reducer.
  if (state.terminalTurn && [
    'message.delta', 'message.interim', 'thinking.delta', 'reasoning.delta',
    'tool.start', 'tool.progress', 'tool.generating',
  ].includes(event.type)) return state;

  // A same-terminal-turn completion after canonical hydration must not add a
  // fabricated provisional row. The integration must schedule a fresh REST
  // refresh on such a completion; wire events carry no reliable turn identity.
  if (event.type === 'message.complete' && state.terminalTurn &&
      state.activeTurnId != null && state.canonicalTerminalTurnId === state.activeTurnId) return state;

  const payload = event.payload || {};

  switch (event.type) {
    case 'gateway.ready':
      return state;

    case 'session.info': {
      return {
        ...state,
        messages: payload.running === false
          ? state.messages.map((message) => message.role === 'assistant' && message.streaming ? { ...message, streaming: false } : message)
          : state.messages,
        activeTurnId: payload.running === true && state.terminalTurn ? createTurnId() : state.activeTurnId,
        title: payload.title || state.title,
        model: payload.model || state.model,
        provider: payload.provider || state.provider,
        reasoningEffort: event.session_id && event.session_id === state.liveSessionId && typeof payload.reasoning_effort === 'string' ? payload.reasoning_effort : ((payload.model && payload.model !== state.model) ? null : state.reasoningEffort),
        reasoningWire: event.session_id && event.session_id === state.liveSessionId && typeof payload.reasoning_effort === 'string' ? (payload.reasoning_effort_wire ?? null) : ((payload.model && payload.model !== state.model) ? null : state.reasoningWire),
        running: Boolean(payload.running ?? state.running),
        todos: Array.isArray(payload.todos) ? payload.todos : state.todos,
        ...foldUsage(state, payload.usage || null),
      };
    }

    case 'session.usage': {
      // ~1/s live ticker while a turn runs (gateway _start_usage_ticker).
      return { ...state, ...foldUsage(state, payload.usage || null) };
    }

    case 'message.start': {
      const turnId = (!state.terminalTurn && state.activeTurnId) || createTurnId();
      const { messages } = ensureStreamingAssistant(state.messages, turnId);
      return {
        ...state,
        messages,
        activeTurnId: turnId,
        running: true,
        interrupted: false,
      };
    }

    case 'message.delta':
    case 'message.interim': {
      const turnId = state.activeTurnId || createTurnId();
      const ensured = ensureStreamingAssistant(state.messages, turnId);
      const messages = ensured.messages.slice();
      const current = messages[ensured.index];
      const nextText =
        event.type === 'message.interim' && payload.already_streamed
          ? payload.text || current.content
          : `${current.content || ''}${payload.text || ''}`;
      messages[ensured.index] = {
        ...current,
        content: nextText,
        streaming: true,
        turn_id: current.turn_id || turnId,
      };
      return {
        ...state,
        messages,
        activeTurnId: state.activeTurnId || turnId,
        running: true,
      };
    }

    case 'message.complete': {
      const turnId = state.activeTurnId || createTurnId();
      const settledIndex = state.terminalTurn && state.activeTurnId
        ? state.messages.findLastIndex((message) => message.role === 'assistant' && message.provisional && message.turn_id === turnId)
        : -1;
      const ensured = settledIndex === -1
        ? ensureStreamingAssistant(state.messages, turnId)
        : { messages: state.messages, index: settledIndex };
      const messages = ensured.messages.slice();
      const current = messages[ensured.index];
      messages[ensured.index] = {
        ...current,
        content: payload.text ?? current.content,
        streaming: false,
        interrupted: payload.status === 'interrupted',
        turn_id: current.turn_id || turnId,
      };
      return {
        ...state,
        messages,
        running: false,
        interrupted: payload.status === 'interrupted',
        statusText: '',
        // Final per-turn authoritative snapshot (outlives the ticker).
        ...foldUsage(state, payload.usage || null),
      };
    }

    case 'thinking.delta':
    case 'reasoning.delta': {
      const turnId = state.activeTurnId || createTurnId();
      const ensured = ensureStreamingAssistant(state.messages, turnId);
      const messages = ensured.messages.slice();
      const current = messages[ensured.index];
      messages[ensured.index] = {
        ...current,
        reasoning: `${current.reasoning || ''}${payload.text || ''}`,
        streaming: true,
        turn_id: current.turn_id || turnId,
      };
      return {
        ...state,
        messages,
        activeTurnId: state.activeTurnId || turnId,
        running: true,
      };
    }

    case 'status.update': {
      const text = payload.text || payload.kind || 'Working…';
      // Keep statusText for the composer; avoid spamming the diagnostics dock.
      return {
        ...state,
        statusText: text,
      };
    }

    case 'todo.updated':
      return { ...state, todos: Array.isArray(payload.todos) ? payload.todos : state.todos };

    // Legacy generating events carry only a name, not a call identity.
    case 'tool.generating':
      return state;

    case 'tool.start':
    case 'tool.progress':
    case 'tool.complete': {
      const toolId =
        payload.tool_id ||
        payload.toolCallId ||
        payload.tool_call_id ||
        `${payload.name || 'tool'}-${Date.now()}`;
      const previousTool = state.tools.find((item) => item.tool_id === toolId);
      // Known call IDs remain owned by their original turn even after a new
      // turn starts. Unknown IDs still support mid-turn reconnects.
      const priorTurnTool = previousTool?.turn_id && state.activeTurnId && previousTool.turn_id !== state.activeTurnId;
      if (priorTurnTool && event.type !== 'tool.complete') return state;
      const turnId =
        (priorTurnTool && previousTool.turn_id) || state.activeTurnId ||
        [...state.messages]
          .reverse()
          .find((message) => message.role === 'user' && message.turn_id)
          ?.turn_id ||
        createTurnId();
      const tool = {
        tool_id: toolId,
        name: payload.name,
        status:
          event.type === 'tool.complete'
            ? payload.error
              ? 'error'
              : 'complete'
            : 'running',
        args: payload.args,
        args_text: payload.args_text || payload.context,
        result: [payload.result_text, payload.result, payload.summary].find((value) => value != null && value !== ''),
        summary: payload.summary,
        duration_s: payload.duration_s,
        progress: payload.progress,
        total: payload.total,
        percent: payload.percent,
        message: payload.message,
        error: payload.error,
        inline_diff: payload.inline_diff,
        turn_id: turnId,
      };
      const tools = upsertTool(state.tools, tool);
      const todos = Array.isArray(payload.todos) ? payload.todos : state.todos;
      const artifacts =
        event.type === 'tool.complete'
          ? mergeArtifacts(state.artifacts, extractArtifactsFromTool(tool))
          : state.artifacts;
      // Tool lifecycle belongs in the inline work trace, not the diagnostics dock.
      return {
        ...state,
        tools,
        todos,
        artifacts,
        activeTurnId: state.activeTurnId || turnId,
        running: event.type === 'tool.complete' || state.terminalTurn ? state.running : true,
      };
    }

    case 'subagent.spawn_requested':
    case 'subagent.start':
    case 'subagent.progress':
    case 'subagent.thinking':
    case 'subagent.tool': {
      const child = subagentEntry(state, event);
      const previous = (state.delegations || []).find((item) => item.id === child.id);
      if (previous?.terminal) return state;
      return {
        ...state,
        delegations: upsertDelegation(state.delegations, child),
        activity: event.type === 'subagent.spawn_requested' && !previous
          ? appendActivity(state, {
              kind: 'delegation',
              text: `Subagent spawned${child.task_count > 1 ? ` (task ${(child.task_index || 0) + 1}/${child.task_count})` : ''}${child.goal ? `: ${child.goal.slice(0, 80)}` : ''}`,
              level: 'info',
            })
          : state.activity,
      };
    }

    case 'subagent.complete': {
      const child = subagentEntry(state, event);
      const wasPending = (state.delegations || []).some((item) => item.id === child.id && !item.terminal);
      return {
        ...state,
        delegations: upsertDelegation(state.delegations, child),
        activity: wasPending
          ? appendActivity(state, {
              kind: 'delegation',
              text: `Subagent ${child.status === 'completed' ? 'finished' : child.status}${Number.isFinite(child.duration_s) ? ` · ${Math.round(child.duration_s)}s` : ''}`,
              level: child.status === 'completed' ? 'info' : 'warning',
            })
          : state.activity,
      };
    }

    case 'approval.request': {
      return {
        ...state,
        approval: {
          command: payload.command,
          choices: payload.choices || ['once', 'session', 'always', 'deny'],
          ...payload,
        },
        activity: appendActivity(state, {
          kind: 'approval',
          text: 'Approval required',
          level: 'warning',
        }),
      };
    }

    case 'clarify.request': {
      return {
        ...state,
        clarify: normalizeClarifyPrompt(payload),
        activity: appendActivity(state, {
          kind: 'clarify',
          text: 'Clarification requested',
          level: 'warning',
        }),
      };
    }

    case 'sudo.request': {
      return {
        ...state,
        sudo: {
          request_id: payload.request_id,
          prompt: payload.prompt || 'Password required',
          ...payload,
        },
      };
    }

    case 'secret.request': {
      return {
        ...state,
        secret: {
          request_id: payload.request_id,
          prompt: payload.prompt || 'Secret required',
          ...payload,
        },
      };
    }

    case 'clarify.expire':
    case 'approval.expire':
      return {
        ...state,
        approval: event.type.startsWith('approval') ? null : state.approval,
        clarify: event.type.startsWith('clarify') ? null : state.clarify,
      };

    case 'request.cancel': {
      // The gateway withdrew an open server→client request (timeout,
      // interrupt, resolved from another surface): tear down only the card
      // carrying that srq id.
      const cancelledId = payload.id;
      if (!cancelledId) return state;
      return {
        ...state,
        approval:
          state.approval?.srq_id === cancelledId ? null : state.approval,
        clarify:
          state.clarify?.srq_id === cancelledId ? null : state.clarify,
        sudo: state.sudo?.srq_id === cancelledId ? null : state.sudo,
        secret: state.secret?.srq_id === cancelledId ? null : state.secret,
      };
    }

    case 'sudo.expire':
      return { ...state, sudo: null };

    case 'secret.expire':
      return { ...state, secret: null };

    case 'background.complete': {
      return {
        ...state,
        activity: appendActivity(state, {
          kind: 'background',
          text: payload.text || payload.summary || 'Background task complete',
          level: payload.error ? 'error' : 'info',
        }),
      };
    }

    case 'error': {
      return {
        ...state,
        messages: state.messages.map((message) => message.role === 'assistant' && message.streaming ? { ...message, streaming: false } : message),
        running: false,
        error: payload.message || 'Hermes error',
        activity: appendActivity(state, {
          kind: 'error',
          text: payload.message || 'Hermes error',
          level: 'error',
        }),
      };
    }

    default:
      return state;
  }
}
