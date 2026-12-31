/**
 * What one chat shows: rows Hermes has saved, turns still coming in, and the
 * message just sent. They are joined by the IDs and positions Hermes supplies,
 * never by comparing text.
 *
 * Hermes numbers a session's events (`seq`), names each turn (`turn_id`), places
 * every chunk of a reply (`segment`, `offset`) and lists the rows a finished turn
 * was saved as (`persisted_turn`).
 */
import { normalizeHistoryMessages, toolsFromNormalizedHistory } from '../chatReducer.js';

const isPrompt = row => row.role === 'user' && !row.display_kind && !row.displayKind;
const lastId = rows => rows.at(-1)?.id ?? null;
let created = 0;

function createTurn(id, after) {
  return {
    id, key: `t${++created}`, after, started: false, automatic: false, done: false, status: null, error: null, saved: null,
    // Text segments and tools in the order they happened.
    items: [], segments: new Map(), tools: new Map(), sealed: 0, at: new Date().toISOString(),
  };
}

export function createTimeline() {
  let rows = [];
  let turns = [];
  let sent = null;
  let seq = 0;
  // Rows first shown under a local key keep it, so nothing remounts on saving.
  const keys = new Map();
  // Where each turn is on screen, for work reported outside the transcript.
  const places = new Map();
  let shownRows = { rows: null, messages: [], tools: [] };

  const current = () => (turns.at(-1)?.done === false ? turns.at(-1) : null);

  function openTurn(id, fresh) {
    const named = id && turns.find(turn => turn.id === id);
    if (named) return named;
    const open = current();
    if (open && (!id || !open.id)) { open.id ||= id || null; return open; }
    // A turn that never reported its end is over once another begins.
    if (open) open.done = true;
    const previous = turns.at(-1);
    // Everything saved after this row belongs to the new turn. Unknown when the
    // rows may already include it, or when the last turn's rows are unproven.
    const after = fresh || (previous && !previous.saved) ? undefined
      : previous?.saved.row_ids?.at(-1) ?? lastId(rows);
    const turn = createTurn(id || null, after);
    turns.push(turn);
    return turn;
  }

  function segmentOf(turn, index) {
    let segment = turn.segments.get(index);
    if (!segment) {
      segment = { index, start: null, text: '', reasoning: '', ends: [] };
      turn.segments.set(index, segment);
      turn.items.push({ segment });
    }
    return segment;
  }

  function addText(turn, { text, segment: index = turn.sealed, offset }) {
    const segment = segmentOf(turn, index);
    // Earlier segments are over, even if the log no longer has their ending.
    turn.sealed = Math.max(turn.sealed, index);
    if (segment.start === null) segment.start = offset ?? 0;
    const at = offset === undefined ? segment.text.length : offset - segment.start;
    // Text is missing in between; the caller has to load the chat again.
    if (at > segment.text.length) return false;
    if (at < 0) { segment.start = offset; segment.text = text; segment.ends = [text.length]; return true; }
    segment.text = segment.text.slice(0, at) + text;
    if (segment.start > 0) segment.ends.push(segment.text.length);
    return true;
  }

  function addTool(turn, type, payload) {
    const id = payload.tool_id || payload.toolCallId;
    if (!id) return;
    const update = {
      tool_id: id, name: payload.name,
      status: type !== 'tool.complete' ? 'running' : payload.error ? 'error' : 'complete',
      args: payload.args, args_text: payload.args_text || payload.context,
      result: [payload.result_text, payload.result, payload.summary].find(value => value != null && value !== ''),
      summary: payload.summary, duration_s: payload.duration_s, progress: payload.progress, total: payload.total,
      percent: payload.percent, message: payload.message, error: payload.error, inline_diff: payload.inline_diff,
    };
    const known = turn.tools.get(id);
    if (!known) turn.items.push({ tool: id });
    turn.tools.set(id, { name: 'tool', ...known, ...Object.fromEntries(Object.entries(update).filter(([, value]) => value !== undefined)) });
  }

  function finish(turn, payload = {}, status) {
    turn.done = true;
    turn.status = status || payload.status || 'complete';
    turn.error = payload.error || null;
    turn.saved = payload.persisted_turn?.complete ? payload.persisted_turn : null;
    const open = turn.segments.get(turn.sealed);
    if (typeof payload.text === 'string' && payload.text && !payload.response_reused) {
      const segment = open || segmentOf(turn, turn.sealed);
      segment.start = 0;
      segment.text = payload.text;
    }
    for (const [id, tool] of turn.tools) if (tool.status === 'running') turn.tools.set(id, { ...tool, status: 'error' });
    const question = turn.saved?.user_row_id;
    if (sent?.turn !== turn || !question || sent.uncertain) return;
    // Another device's message can start first; ours is still waiting.
    if (sent.rowId && sent.rowId !== question) sent.turn = null;
    else sent.rowId = question;
  }

  /**
   * Apply one gateway event. `fresh` marks a replay from the start of the log,
   * where rows on screen may already include the turn.
   * @returns {'duplicate'|'ignored'|'applied'|'started'|'finished'|'gap'}
   */
  function apply(event, { fresh = false } = {}) {
    if (Number.isInteger(event.seq)) {
      if (event.seq <= seq) return 'duplicate';
      seq = event.seq;
    }
    const payload = event.payload || {};
    switch (event.type) {
      case 'message.start': {
        const turn = openTurn(payload.turn_id, fresh);
        if (turn.started) return 'ignored';
        turn.started = true;
        turn.automatic = Boolean(payload.display_kind);
        if (sent && !sent.turn && !turn.automatic) sent.turn = turn;
        return 'started';
      }
      case 'message.delta':
        if (typeof payload.text !== 'string' || !payload.text) return 'ignored';
        return addText(openTurn(payload.turn_id, fresh), payload) ? 'applied' : 'gap';
      case 'message.interim': {
        const turn = openTurn(payload.turn_id, fresh);
        const segment = segmentOf(turn, payload.segment ?? turn.sealed);
        if (payload.text) { segment.text = payload.text; segment.start = 0; }
        turn.sealed = segment.index + 1;
        return 'applied';
      }
      case 'thinking.delta':
      case 'reasoning.delta': {
        if (!payload.text) return 'ignored';
        const turn = openTurn(null, fresh);
        segmentOf(turn, turn.sealed).reasoning += payload.text;
        return 'applied';
      }
      case 'tool.start':
      case 'tool.progress':
      case 'tool.complete': {
        // A tool can report its end after its turn did.
        const id = payload.tool_id || payload.toolCallId;
        addTool(turns.find(turn => turn.tools.has(id)) || openTurn(null, fresh), event.type, payload);
        return 'applied';
      }
      case 'message.complete':
        finish(openTurn(payload.turn_id, fresh), payload);
        return 'finished';
      case 'error':
        if (!current()) return 'ignored';
        finish(current(), { error: payload.message || payload.error || 'The turn failed.' }, 'error');
        return 'finished';
      case 'session.info':
        if (payload.running !== false || !current()) return 'ignored';
        finish(current(), {}, 'interrupted');
        return 'finished';
      default:
        return 'ignored';
    }
  }

  /**
   * The log no longer reaches back to where the open reply began. Hermes also
   * reports the reply so far, taken before the replay, so it ends at one of the
   * chunk boundaries the replay contains.
   */
  function fillStart(inflight) {
    if (typeof inflight?.assistant !== 'string') return;
    const turn = current() || openTurn(null, true);
    if (turn.started) return;
    turn.automatic = Boolean(inflight.display_kind);
    const segment = turn.segments.get(turn.sealed) || segmentOf(turn, turn.sealed);
    if (segment.start === null) { segment.start = 0; segment.text = inflight.assistant; segment.whole = true; return; }
    if (!segment.start) return;
    const end = segment.ends.findLast(length => inflight.assistant.endsWith(segment.text.slice(0, length)));
    if (!end) return;
    const from = inflight.assistant.length - end;
    segment.text = inflight.assistant.slice(Math.max(0, from - segment.start), from) + segment.text;
    segment.start = 0;
  }

  // Where the open turn's saved rows begin. Hermes saves a turn step by step, so
  // rows of a running turn can already be in the page.
  function turnStart(turn) {
    const own = turn.saved?.user_row_id ?? (sent?.turn === turn ? sent.rowId : null);
    if (own) {
      const index = rows.findIndex(row => row.id === own);
      if (index >= 0) return index;
    }
    if (turn.after !== undefined) {
      if (turn.after === null) return 0;
      // New rows always get higher IDs, so this holds even before that row has
      // been read. Searched from the end: compression can re-save older messages
      // under higher IDs, and those keep their earlier place.
      const index = rows.findLastIndex(row => row.id <= turn.after);
      if (index >= 0) return index + 1;
    }
    const index = rows.findLastIndex(turn.automatic ? row => row.role === 'user' : isPrompt);
    return index < 0 ? rows.length : index;
  }

  /**
   * Replace the saved rows. `finished` are the turns that had ended before the
   * rows were requested; the rows now stand in for them.
   */
  function setRows(next, finished = []) {
    rows = next;
    const ids = new Set(rows.map(row => row.id));
    if (sent && !sent.rowId) sent.rowId = findSent()?.id ?? null;
    turns = turns.filter(turn => {
      if (!turn.done) return true;
      if (turn.saved) {
        if (!turn.saved.row_ids.every(id => ids.has(id))) return !finished.includes(turn);
        keepKeys(turn);
        return false;
      }
      if (!finished.includes(turn)) return true;
      // Nothing proves how this turn was saved. Keep it only if nothing was.
      return !rows.slice(turnStart(turn)).some(row => row.role === 'assistant') && turn.items.length > 0;
    });
    if (sent?.rowId && ids.has(sent.rowId)) {
      keys.set(sent.rowId, sent.id);
      keys.set(`turn-row-${sent.rowId}`, sent.turnId);
      sent = null;
    }
  }

  function findSent() {
    // Its turn has begun, so the question is the first one in that turn.
    if (sent.accepted) return sent.turn && !sent.turn.done ? rows.slice(turnStart(sent.turn)).find(isPrompt) : null;
    // Hermes never answered the send. This is the one case where nothing links
    // the message to a row, so only an exact copy sent since then counts.
    return sent.uncertain ? rows.find(row => row.id > sent.after && isPrompt(row) && row.content === sent.input) : null;
  }

  function keepKeys(turn) {
    const question = `turn-row-${turn.saved.user_row_id}`;
    places.set(turn.key, sent?.turn === turn ? sent.turnId : keys.get(question) ?? question);
    const saved = new Set(turn.saved.row_ids);
    const answers = rows.filter(row => saved.has(row.id) && row.role === 'assistant' && row.content);
    const segments = turn.items.filter(item => item.segment?.text).map(item => item.segment);
    if (answers.length === segments.length) answers.forEach((row, i) => keys.set(row.id, segmentKey(turn, segments[i])));
  }

  const segmentKey = (turn, segment) => `reply-${turn.id || turn.at}-${segment.index}`;

  function savedView() {
    if (shownRows.rows === rows && shownRows.keys === keys.size) return shownRows;
    const messages = normalizeHistoryMessages(rows).map(row => (keys.has(row.id) || keys.has(row.turn_id)
      ? { ...row, id: keys.get(row.id) ?? row.id, turn_id: keys.get(row.turn_id) ?? row.turn_id } : row));
    shownRows = { rows, keys: keys.size, messages, tools: toolsFromNormalizedHistory(messages) };
    return shownRows;
  }

  function sentMessage() {
    return {
      id: sent.id, role: 'user', content: sent.text, turn_id: sent.turnId, row_id: sent.rowId || undefined,
      ...(sent.input === undefined || sent.input === sent.text ? {} : { replayText: sent.input }),
      attachments: sent.attachments || [], timestamp: sent.at, streaming: false, interrupted: false,
      provisional: true, local: true, uncertainSubmission: sent.uncertain || undefined,
    };
  }

  function turnView(turn, turnId, covered) {
    const messages = [];
    const last = turn.items.findLast(item => item.segment)?.segment;
    for (const { segment } of turn.items) {
      if (!segment) continue;
      const open = !turn.done && segment === last && segment.index >= turn.sealed;
      if (!segment.text && !segment.reasoning && !open) continue;
      const shape = `${turnId}|${open}|${turn.status}|${segment.text.length}|${segment.reasoning.length}|${segment.start}`;
      if (segment.shape !== shape) {
        segment.shape = shape;
        segment.message = {
          id: segmentKey(turn, segment), role: 'assistant', turn_id: turnId, reasoning: segment.reasoning,
          content: segment.start > 0 ? `…${segment.text}` : segment.text, streaming: open, provisional: true,
          interrupted: turn.done && segment === last && turn.status === 'interrupted', timestamp: turn.at,
        };
      }
      messages.push(segment.message);
    }
    // A running turn needs a row to hang its progress on.
    if (!turn.done && !messages.some(row => row.streaming)) {
      messages.push({ id: `reply-${turn.id || turn.at}-${turn.sealed}`, role: 'assistant', turn_id: turnId, content: '',
        reasoning: '', streaming: true, provisional: true, interrupted: false, timestamp: turn.at });
    }
    const tools = [...turn.tools.values()].map(tool => ({ ...tool, turn_id: turnId }));
    return { messages: [...covered.messages, ...messages], tools: [...covered.tools, ...tools] };
  }

  // Saved steps of an open turn that the event log no longer covers.
  function savedSteps(turn, own) {
    if (turn.started) return own.filter(row => row.role === 'user');
    const whole = [...turn.segments.values()].some(segment => segment.whole);
    const firstIsTool = Boolean(turn.items[0]?.tool);
    return own.filter(row => {
      if (row.role === 'user') return true;
      if (row.role === 'tool') return !turn.tools.has(row.tool_call_id);
      if (whole) return false;
      const calls = row.tool_calls || [];
      const seen = calls.some(call => turn.tools.has(call.id));
      if (seen) return firstIsTool && calls.some(call => call.id === turn.items[0].tool);
      return calls.length > 0 || !turn.segments.size;
    });
  }

  function savedOnly() {
    const { messages, tools } = savedView();
    return { messages, tools, running: false };
  }

  function view() {
    const saved = savedView();
    const open = turns[0];
    if (!open && !sent) return savedOnly();
    let messages = saved.messages;
    let tools = saved.tools;
    let shownSent = false;
    turns.forEach((turn, i) => {
      const from = turnStart(turn);
      const next = turns[i + 1];
      const to = next ? Math.max(from, turnStart(next)) : rows.length;
      const own = savedSteps(turn, saved.messages.slice(from, to));
      if (i === 0) {
        messages = saved.messages.slice(0, from);
        const kept = new Set(messages.map(row => row.turn_id));
        tools = saved.tools.filter(tool => kept.has(tool.turn_id));
      }
      messages = [...messages, ...own.filter(row => row.role === 'user')];
      const mine = sent?.turn === turn && !own.some(row => row.role === 'user' && row.row_id === sent.rowId);
      if (mine) { messages = [...messages, sentMessage()]; shownSent = true; }
      const turnId = (mine ? sent.turnId : own.findLast(row => row.role === 'user')?.turn_id) || `turn-${turn.id || turn.at}`;
      places.set(turn.key, turnId);
      const steps = own.filter(row => row.role !== 'user');
      const part = turnView(turn, turnId, {
        messages: steps.filter(row => row.role === 'assistant').map(row => ({ ...row, turn_id: turnId })),
        tools: toolsFromNormalizedHistory(steps).map(tool => ({ ...tool, turn_id: turnId })),
      });
      messages = [...messages, ...part.messages];
      tools = [...tools, ...part.tools];
    });
    if (sent && !shownSent && !rows.some(row => row.id === sent.rowId)) messages = [...messages, sentMessage()];
    return { messages, tools, running: Boolean(current()) || Boolean(sent && !sent.uncertain && !sent.turn?.done) };
  }

  return {
    apply, fillStart, setRows, view, savedOnly,
    get rows() { return rows; },
    get seq() { return seq; },
    get sent() { return sent; },
    get turn() { return current(); },
    get finished() { return turns.filter(turn => turn.done); },
    setSent(next) { sent = next; },
    placeOf(key) { return places.get(key); },
    keyOf(rowId) { return keys.get(rowId); },
    /** Whether rows read earlier already hold everything the log reported. */
    coveredBy(page) {
      const ids = new Set(page.map(row => row.id));
      return turns.every(turn => turn.done && turn.saved?.row_ids.every(id => ids.has(id)));
    },
    /**
     * The event numbers start again. `keep` holds on to what an unfinished turn
     * had written; otherwise the log is about to supply it again.
     */
    restart({ keep = false } = {}) {
      seq = 0;
      if (!keep) { turns = []; if (sent) sent.turn = null; }
      else if (current()) finish(current(), {}, 'interrupted');
    },
    /** Hermes replaced everything from this row on with a new message. */
    rewind(rowId, message) {
      const index = rows.findIndex(row => row.id === rowId);
      if (index >= 0) rows = rows.slice(0, index);
      const turn = current();
      turns = turn ? [turn] : [];
      if (turn) turn.after = lastId(rows);
      sent = { ...message, turn };
    },
    skipTo(value) { seq = Math.max(seq, value || 0); },
  };
}
