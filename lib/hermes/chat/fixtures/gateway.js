/**
 * A small Hermes for tests. It follows what the recordings in this folder show:
 * numbered events in a bounded log, rows saved while a turn runs, an in-progress
 * reply without a turn ID, and a new live session once an idle one is dropped.
 */
export function createFakeHermes({ rows = [], logSize = 512, log = true, id = 'chat' } = {}) {
  const hermes = {
    id, rows: [...rows], events: [], seq: 0, live: 'live-1', epoch: 'epoch-1', running: false, turn: null,
    clients: new Set(), calls: [], hold: {}, slow: {}, fail: {}, denied: false, nextRow: Math.max(0, ...rows.map(row => row.id)) + 1,
  };
  let turns = 0;

  hermes.emit = (type, payload = {}) => {
    const event = { type, payload, session_id: hermes.live, seq: ++hermes.seq };
    hermes.events = [...hermes.events, event].slice(-logSize);
    for (const client of hermes.clients) if (client.connectionState === 'open') client.deliver(event);
  };
  hermes.save = row => { const saved = { id: hermes.nextRow++, ...row }; hermes.rows.push(saved); return saved; };

  /** Start a turn; the question is saved before its first event. */
  hermes.begin = text => {
    const question = hermes.save({ role: 'user', content: text });
    hermes.turn = { id: `turn-${++turns}`, rows: [question.id], segments: [''], text: '' };
    hermes.running = true;
    hermes.emit('message.start', { turn_id: hermes.turn.id });
    return question.id;
  };
  hermes.write = text => {
    const { turn } = hermes;
    const segment = turn.segments.length - 1;
    const offset = turn.segments[segment].length;
    turn.segments[segment] += text;
    hermes.emit('message.delta', { turn_id: turn.id, segment, offset, text });
  };
  hermes.tool = (toolId, result) => {
    const { turn } = hermes;
    const segment = turn.segments.length - 1;
    if (turn.segments[segment]) hermes.emit('message.interim', { turn_id: turn.id, segment, text: turn.segments[segment], already_streamed: true });
    turn.rows.push(hermes.save({ role: 'assistant', content: turn.segments[segment], tool_calls: [{ id: toolId }] }).id);
    hermes.emit('tool.start', { tool_id: toolId, name: 'terminal' });
    hermes.emit('tool.complete', { tool_id: toolId, name: 'terminal', result });
    turn.rows.push(hermes.save({ role: 'tool', tool_call_id: toolId, tool_name: 'terminal', content: result }).id);
    turn.segments.push('');
  };
  hermes.finish = (status = 'complete') => {
    const { turn } = hermes;
    const text = turn.segments.at(-1);
    const answer = hermes.save({ role: 'assistant', content: text }).id;
    turn.rows.push(answer);
    hermes.running = false;
    hermes.turn = null;
    hermes.emit('message.complete', { turn_id: turn.id, text, status,
      persisted_turn: { complete: true, row_ids: turn.rows, user_row_id: turn.rows[0], final_assistant_row_id: answer } });
    hermes.emit('session.info', { running: false });
  };
  /** The live session is gone, as after a restart or a long absence. */
  hermes.renew = ({ epoch = hermes.epoch } = {}) => {
    hermes.live = hermes.live.replace(/\d+$/, n => Number(n) + 1);
    Object.assign(hermes, { epoch, events: [], seq: 0, running: false, turn: null });
  };

  async function call(name, args, run) {
    hermes.calls.push([name, ...args]);
    if (hermes.hold[name]) await hermes.hold[name];
    if (hermes.fail[name]) throw hermes.fail[name];
    if (hermes.denied && !name.startsWith('prompt')) throw new Error('403: Forbidden');
    const reply = run();
    // The answer is already fixed, but still on its way.
    if (hermes.slow[name]) await hermes.slow[name];
    return reply;
  }
  // The latest rows, or those before the latest `offset`.
  const page = ({ limit = 500, offset = 0 } = {}, cut = Infinity) => {
    const rows = hermes.rows.slice(0, hermes.rows.length - offset);
    return { session_id: hermes.id, profile: 'default', pagination: { has_more: rows.length > limit },
      messages: structuredClone(rows.slice(-limit)).map(row => (row.role === 'tool' ? { ...row, content: row.content.slice(0, cut) } : row)) };
  };

  /** One device. `drop()` loses its socket without Hermes noticing. */
  hermes.client = () => {
    const client = {
      descriptor: { profile: '' }, connectionState: 'open', historyRewrite: true,
      deliver: event => client.chat?.onEvent(structuredClone(event)),
      drop() { client.connectionState = 'closed'; client.chat?.connection('closed'); },
      reconnect() { client.connectionState = 'open'; client.chat?.connection('open'); return client.chat?.sync(); },
      sessions: {
        get: id => call('get', [id], () => ({ id, title: 'Test chat', message_count: hermes.rows.length, last_activity_at: 1 })),
        getLatestDescendant: async () => null,
        getMessages: (id, options) => call('getMessages', [id, options], () => page(options)),
        getLatestMessages: id => call('getLatestMessages', [id], () => page({ limit: 32 }, 256)),
        resume: (id, options) => call('resume', [id, options], () => ({ session_id: hermes.live, session_key: id, resumed: id, running: hermes.running,
          inflight: hermes.running ? { assistant: hermes.turn.segments.join(''), streaming: true, user: '' } : null })),
        eventsSince: (live, seen) => call('eventsSince', [live, seen], () => {
          if (!log) throw Object.assign(new Error('unknown method'), { code: -32601 });
          const events = hermes.events.filter(event => event.seq > seen);
          return structuredClone({ events, latest_seq: hermes.seq, epoch: hermes.epoch, count: events.length,
            truncated: seen > hermes.seq || (events[0] ? events[0].seq > seen + 1 : hermes.seq > seen) });
        }),
        usage: async () => ({}), steer: async () => ({ status: 'queued' }),
      },
      activity: { list: async () => ({ subagents: [] }) },
      prompt: {
        submit: (live, text, options = {}) => call('submit', [live, text, options], () => {
          if (options.truncate_before_row_id) hermes.rows = hermes.rows.filter(row => row.id < options.truncate_before_row_id);
          return { status: 'streaming', user_row_id: hermes.begin(text) };
        }),
      },
    };
    hermes.clients.add(client);
    return client;
  };
  return hermes;
}
