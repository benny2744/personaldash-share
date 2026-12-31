/**
 * One open chat. It is created when a chat goes on screen and disposed when
 * another takes its place, so nothing about it can leak into the next one.
 *
 * `sync()` is the only way it catches up with Hermes: on opening, after a
 * reconnect, when text is missing and when a turn starts elsewhere or ends.
 * It attaches, replays the events it missed, then reads the saved rows.
 */
import { chatReducer } from '../chatReducer.js';
import { classifyBusyError, classifyBusyResult } from '../busyInput.js';
import { validateTranscriptIdentity } from '../canonicalRefresh.js';
import { findBranchMarker, resolveResumeTarget } from '../resumeTarget.js';
import { hasUnseenTurns, isRewindRefusal, isRowId, rewindActions } from '../rewind.js';
import { createTimeline } from './timeline.js';

const PAGE = 32;
const SHOWN = 500;
// How long the full rows wait for something to be on screen first.
const PREVIEW_WAIT = 1500;
const PROMPTS = new Set(['approval', 'clarify', 'sudo', 'secret']);
// Hermes answers these before it has done anything with a message.
const REFUSED = [4002, 4010, -32601, -32602];
const REFUSED_IMAGE = [4009, 4121, 5027, 4017, 4018];
export const UNKNOWN_OUTCOME = 'Submission outcome is unknown. Check the conversation before retrying.';
const isId = value => typeof value === 'string' && value.length > 0 && value === value.trim();
const statusOf = error => /^(\d{3}):/.exec(String(error?.message || ''))?.[1];
const failure = (message, code) => Object.assign(new Error(message), { code });
let created = 0;

export const isDenied = error => ['401', '403'].includes(statusOf(error));

/** Every profile a reply names must be exact, agree and match the one asked for. */
function namesOnly(parts, profile) {
  const names = parts.flatMap(part => ['profile', 'profile_name'].filter(key => Object.hasOwn(part, key)).map(key => part[key]));
  return names.every(name => isId(name) && name === names[0] && (!profile || name === profile));
}

/**
 * The stored chat a reply is about, or null when it is not certain. `target` is
 * the chat that was resumed, null for one just created. `known` is the owner an
 * earlier reply gave the same live session.
 */
function ownerOf(result, target, profile, known) {
  const parts = [result, result?.info].filter(Boolean);
  if (!isId(result?.session_id) || !namesOnly(parts, profile)) return null;
  const stored = parts.filter(part => Object.hasOwn(part, 'stored_session_id')).map(part => part.stored_session_id)
    .filter(id => target !== null || id != null);
  if (stored.length) return stored.every(id => isId(id) && id === stored[0]) ? stored[0] : null;
  return target && result.session_key === target && result.resumed === target && (!known || known === target) ? target : null;
}

/** A session row's title, when the row is certainly about this chat. */
function titleOf(row, id, profile) {
  if (!row || (row.session_id != null && row.session_id !== id) || (row.id != null && row.id !== id) ||
      !namesOnly([row], profile)) return '';
  return isId(row.title) ? row.title : '';
}

/**
 * @param {{
 *   id?: string|null, remembered?: boolean, runtime: object, copies: object, side: object,
 *   bindings?: Map<string, string>, mayShowSaved?: () => boolean,
 *   onOpened?: Function, onVerified?: Function, onDenied?: Function, onMissing?: Function, onMoved?: Function,
 * }} options `side` is the previous chat's reducer state: everything on screen
 * apart from the transcript. `remembered` marks a chat reopened after a reload.
 * `onOpened` gets the stored ID and the one it replaces, null for a new chat.
 */
export function createChat({ id = null, remembered = false, runtime, copies, side, bindings = new Map(), mayShowSaved = () => true,
  onOpened, onVerified, onDenied, onMissing, onMoved }) {
  const profile = runtime.descriptor.profile || '';
  const timeline = createTimeline();
  const listeners = new Set();
  const key = ++created;
  // Reducer turn IDs, so subagents appear under the turn that started them.
  const turnKeys = new Map();
  let storedId = id;
  // The continuation being resumed, before Hermes has confirmed it.
  let targetId = null;
  // The profile that serves this chat's history; every page must agree.
  let servingProfile = null;
  let liveId = null;
  let epoch = null;
  let session = null;
  let title = '';
  let hasMore;
  // The rows are a light preview: the latest ones, with tool output cut short.
  let preview = false;
  let disposed = false;
  let opened = false;
  let verified = false;
  let attached = false;
  let caughtUp = false;
  // Events that arrive while missed ones are being fetched.
  let held = null;
  let replaying = false;
  let gap = false;
  let lost = null;
  let healed = null;
  // The run in progress. Losing the socket drops it, so a request stuck on a
  // dead network cannot hold up the next one.
  let syncing = null;
  let attempts = 0;
  let retryTimer = null;
  let problem = '';
  let notice = '';
  // What the user is doing to this chat: one thing at a time.
  let doing = '';
  let creating = null;
  let early = null;
  let shown = timeline.savedOnly();
  let snapshot;

  side = chatReducer(side, { type: 'session.switching', payload: {} });
  const reduce = action => { side = chatReducer(side, action); };
  const online = () => runtime.connectionState === 'open';
  const isReady = () => attached && caughtUp && verified;

  function emit() {
    if (disposed) return;
    // While catching up, what is on screen stays until the whole step is done.
    if (!verified) shown = timeline.savedOnly();
    else if (caughtUp || !syncing) shown = timeline.view();
    snapshot = project();
    for (const listener of listeners) listener();
  }

  function project() {
    const opening = Boolean(storedId) && !opened;
    const name = side.title || title;
    return {
      key, id: storedId, title: name, opening, ready: isReady(), problem: isReady() ? '' : problem, notice, doing,
      // After a reload the chat was already open, so the page stays as it was.
      restoring: opening && remembered,
      state: {
        ...side, title: name, switching: opening && !remembered, messages: shown.messages, tools: shown.tools,
        running: side.running || shown.running,
        delegations: side.delegations.map(child => {
          const place = timeline.placeOf(turnKeys.get(child.turn_id));
          return place && place !== child.turn_id ? { ...child, turn_id: place } : child;
        }),
      },
    };
  }

  // ── Reading ─────────────────────────────────────────────────────────────
  async function readRows(sessionId, options) {
    const page = await runtime.sessions.getMessages(sessionId, options);
    try {
      servingProfile = validateTranscriptIdentity(page, sessionId, profile, servingProfile);
    } catch {
      throw failure('Hermes returned a different chat.', 'identity');
    }
    if (!Array.isArray(page.messages)) throw failure('Hermes returned a different chat.', 'identity');
    return { rows: page.messages, hasMore: page.pagination?.has_more === true };
  }
  const readLatest = (limit = PAGE) => readRows(storedId, { order: 'latest', limit });
  // Where a page starts in the rows already here. Only rows stored exactly as
  // Hermes sent them can be continued.
  const joinsAt = page => (typeof hasMore === 'boolean' && page.rows.length
    ? timeline.rows.findIndex(row => row.id === page.rows[0].id) : -1);
  /** The latest rows, enough of them to continue what is on screen. */
  async function readNew() {
    const page = await readLatest();
    return page.hasMore && timeline.rows.length && !preview && joinsAt(page) < 0 ? readLatest(SHOWN) : page;
  }
  /** Rows above the ones here, without reading those again. */
  async function readOlder() {
    const [first] = timeline.rows;
    // One row of overlap shows where they join.
    const older = await readRows(storedId, { order: 'latest', limit: SHOWN - timeline.rows.length + 1, offset: timeline.rows.length - 1 });
    const at = older.rows.findIndex(row => row.id === first.id);
    return at < 0 ? null : { rows: older.rows.slice(0, at), hasMore: older.hasMore };
  }

  function showCopy(copy) {
    if (!copy?.rows.length || disposed || verified || timeline.rows.length || !mayShowSaved()) return false;
    title ||= copy.title || '';
    hasMore = copy.hasMore;
    timeline.setRows(copy.rows);
    emit();
    return true;
  }
  /** Without a copy, a light preview is on screen well before the full rows. */
  async function showPreview(signal) {
    const asked = storedId;
    let page;
    try {
      page = await runtime.sessions.getLatestMessages?.(asked, { signal });
      validateTranscriptIdentity(page, asked, profile);
    } catch (error) {
      if (!signal?.aborted && isDenied(error)) deny();
      return false;
    }
    if (asked !== storedId || !Array.isArray(page.messages)) return false;
    return showCopy({ rows: page.messages }) && (preview = true);
  }
  /** Resolves once a saved copy or a preview is shown, or neither will be soon. */
  function showSomething() {
    if (showCopy(copies.peek(profile, storedId))) return null;
    return new Promise(resolve => {
      const limit = setTimeout(resolve, PREVIEW_WAIT);
      const loading = new AbortController();
      const done = () => { clearTimeout(limit); loading.abort(); resolve(); };
      const tries = [copies.read(profile, storedId).then(showCopy), showPreview(loading.signal)];
      for (const attempt of tries) attempt.then(shown => { if (shown) done(); }).catch(() => {});
      void Promise.allSettled(tries).then(done);
    });
  }

  /** Show the saved copy and ask for the latest rows, without waiting for a socket. */
  function open() {
    snapshot = project();
    if (!storedId) return;
    const asked = storedId;
    // The full rows come after, so they do not slow the first ones down.
    early = Promise.resolve(showSomething()).then(readNew).then(page => {
      if (!disposed && !verified && asked === storedId) { adopt(page); emit(); }
      return page;
    }).catch(error => {
      if (isDenied(error)) deny();
      return null;
    });
  }

  function adopt(page, finished) {
    const at = joinsAt(page);
    const above = at > 0 ? timeline.rows.slice(0, at) : [];
    if (at <= 0) hasMore = page.hasMore;
    preview = false;
    timeline.setRows([...above, ...page.rows], finished);
  }

  // ── Catching up ─────────────────────────────────────────────────────────
  function sync() {
    if (disposed || !storedId || !online()) return Promise.resolve();
    if (syncing) { syncing.again = true; return syncing.done; }
    clearTimeout(retryTimer);
    const run = { again: false, done: null };
    const current = () => !disposed && syncing === run;
    syncing = run;
    run.done = (async () => {
      try {
        do { run.again = false; await catchUp(current); } while (run.again && current() && online());
        if (current()) { attempts = 0; problem = ''; }
      } catch (error) {
        if (current() && online()) fail(error);
      } finally {
        if (syncing === run) { syncing = null; emit(); }
      }
    })();
    return run.done;
  }

  function fail(error) {
    if (isDenied(error)) return deny();
    problem = error?.message || String(error);
    if (error?.code !== 'identity') retryTimer = setTimeout(sync, Math.min(30_000, 1000 * 2 ** attempts++));
  }

  function deny() {
    if (!disposed) onDenied?.(profile);
  }

  async function catchUp(current) {
    const open = timeline.turn;
    let reply = null;
    if (gap) {
      gap = attached = caughtUp = false;
      timeline.restart();
    }
    if (!attached) {
      if (remembered && !opened) {
        // Resuming a chat that no longer exists can create an empty one.
        try { session = await runtime.sessions.get(storedId); } catch (error) {
          if (isDenied(error)) throw error;
          if (current() && statusOf(error) === '404') { onMissing?.(storedId); return; }
        }
        if (!current()) return;
      }
      const lookup = read => async (...args) => {
        try { return await read(...args); } catch (error) {
          if (current() && isDenied(error)) deny();
          throw error;
        }
      };
      const target = await resolveResumeTarget(storedId, {
        getLatestDescendant: lookup(runtime.sessions.getLatestDescendant), getSession: lookup(runtime.sessions.get),
      });
      if (!current()) return;
      targetId = target;
      reply = await runtime.sessions.resume(target, { omitMessages: true });
      if (!current()) return;
      attach(reply, target);
      if (!attached) return;
      emit();
    }
    let whole = true;
    if (!caughtUp) {
      try {
        whole = await replay(reply, current);
      } catch (error) {
        // A retry needs a fresh resume reply to reconcile the running turn.
        if (current()) attached = false;
        throw error;
      }
      if (!current()) return;
    }
    // Ended before the rows are asked for, so the rows stand in for them.
    const { finished } = timeline;
    let page = verified ? null : await early;
    early = null;
    if (!current()) return;
    if (!page || !whole || !timeline.coveredBy(page.rows)) page = await readNew();
    if (!current()) return;
    adopt(page, finished);
    verified = opened = caughtUp = true;
    remembered = false;
    onVerified?.();
    if (lost && timeline.sent?.id === lost) notice = UNKNOWN_OUTCOME;
    lost = null;
    // Hermes stopped mid-answer and saved none of it.
    if (open?.status === 'interrupted' && timeline.finished.includes(open)) reduce({ type: 'mark.interrupted', payload: { onlyIfUnsettled: true } });
    emit();
    if (hasMore && timeline.rows.length < SHOWN) {
      const older = await readOlder().catch(error => {
        if (isDenied(error)) throw error;
        return null;
      });
      if (!current()) return;
      if (older) {
        hasMore = older.hasMore;
        timeline.setRows([...older.rows, ...timeline.rows]);
        emit();
      }
    }
    if (reply) details();
    else save();
  }

  function attach(reply, target) {
    const binding = `${profile}\u0000${reply?.session_id}`;
    const owner = ownerOf(reply, target, profile, bindings.get(binding));
    if (!owner) throw failure('Session identity could not be verified. Retry opening this chat.', 'identity');
    // An open chat keeps its draft and files, so it cannot turn into another one.
    if (opened && owner !== target) { onMoved?.(owner); return; }
    bindings.set(binding, owner);
    if (reply.session_id !== liveId) {
      timeline.restart({ keep: reply.running !== true });
      epoch = null;
    }
    if (owner !== storedId) { early = null; servingProfile = null; }
    const from = storedId;
    liveId = reply.session_id;
    storedId = owner;
    attached = true;
    caughtUp = false;
    held = [];
    const info = reply.info || {};
    reduce({ type: 'session.bound', payload: {
      liveSessionId: liveId, storedSessionId: storedId, title: info.title || reply.title || title,
      model: info.model, provider: info.provider, reasoningEffort: info.reasoning_effort,
      reasoningWire: info.reasoning_effort_wire,
      ...(typeof reply.running === 'boolean' ? { running: reply.running } : {}),
    } });
    reduce({ type: 'clear.prompt' });
    showPrompts(reply);
    onOpened?.(storedId, from);
  }

  // Resolves false when the log could not supply everything since `seq`.
  async function replay(reply, current) {
    const since = async seq => {
      try { return await runtime.sessions.eventsSince?.(liveId, seq); } catch (error) {
        if (error?.code === -32601) return null;
        throw error;
      }
    };
    const before = timeline.turn;
    let log = await since(timeline.seq);
    if (log && timeline.seq && (log.truncated || (epoch && log.epoch && log.epoch !== epoch))) {
      timeline.restart();
      log = await since(0);
    }
    if (!current()) return false;
    epoch = log?.epoch || epoch;
    const fresh = timeline.seq === 0;
    const events = log?.events || [];
    // A page opened just now cares about the turn in progress, not past ones.
    const last = events.findLastIndex(event => event.type === 'message.start');
    const over = reply?.running === false || events.slice(Math.max(0, last)).some(event => event.type === 'message.complete');
    replaying = true;
    events.forEach((event, index) => handle(event, { fresh, quiet: fresh && (over || index < last) }));
    if (reply?.running) timeline.fillStart(reply.inflight);
    if (reply?.running === false && before && timeline.turn === before) timeline.apply({ type: 'session.info', payload: { running: false } });
    timeline.skipTo(log?.latest_seq);
    showPrompts(log);
    const late = held || [];
    held = null;
    for (const event of late) handle(event);
    const { sent } = timeline;
    if (reply?.running === false && sent?.accepted && !sent.turn) {
      // Hermes took this message but is not working on it, as after a restart.
      reduce({ type: 'user.uncertain', payload: { id: sent.id } });
      timeline.setSent({ ...sent, uncertain: true });
      lost = sent.id;
    }
    replaying = false;
    return Boolean(log) && !log.truncated;
  }

  function details() {
    const live = liveId;
    const still = () => !disposed && attached && live === liveId;
    void Promise.resolve(session || runtime.sessions.get(storedId)).then(row => {
      if (!still() || !row) return;
      session = row;
      title ||= titleOf(row, storedId, profile);
      reduce({ type: 'stats.cold', payload: row });
      if (title && !side.title) reduce({ type: 'session.bound', payload: { liveSessionId: liveId, storedSessionId: storedId, title } });
      emit();
    }).catch(error => { if (still() && isDenied(error)) deny(); }).then(save);
    void runtime.sessions.usage(live).then(usage => {
      if (!still()) return;
      reduce({ type: 'usage.baseline', payload: usage });
      reduce({ type: 'usage.set', payload: usage });
      emit();
    }).catch(() => {});
    // Subagents that started or ended while this device was away.
    const baseline = side.delegations;
    void Promise.resolve(runtime.activity?.list?.(live)).then(result => {
      if (!still() || !Array.isArray(result?.subagents)) return;
      reduce({ type: 'delegations.hydrate', payload: { liveSessionId: live, baseline, subagents: result.subagents, failures: result.delegations } });
      emit();
    }).catch(() => {});
  }

  function save() {
    if (disposed || !verified || !timeline.rows.length) return;
    const rows = timeline.rows.slice(-SHOWN);
    void copies.save(profile, storedId, { rows, title: side.title || title, hasMore: Boolean(hasMore) || rows.length < timeline.rows.length }, session);
  }

  // ── Live events ─────────────────────────────────────────────────────────
  function handle(event, { fresh = false, quiet = false } = {}) {
    const outcome = timeline.apply(event, { fresh });
    if (outcome === 'duplicate' || quiet) return;
    reduce({ type: 'event', payload: event });
    if (timeline.turn && side.activeTurnId) turnKeys.set(side.activeTurnId, timeline.turn.key);
    if (outcome === 'gap' && healed !== timeline.turn?.id) {
      // Read the turn again from the start, once. If that fails too, the saved
      // answer replaces it when the turn ends.
      healed = timeline.turn?.id;
      gap = true;
      queueMicrotask(sync);
      return;
    }
    if (outcome === 'finished') session = null;
    // A turn that ended is now saved. One that began elsewhere has a question
    // this screen has not seen. A replay is always followed by reading the rows.
    if (!replaying && (outcome === 'finished' || (outcome === 'started' && (!timeline.sent || timeline.sent.uncertain)))) queueMicrotask(sync);
  }

  function onEvent(event) {
    if (disposed || !liveId || event?.session_id !== liveId) return;
    if (held) { held.push(event); return; }
    if (!attached) return;
    handle(event);
    emit();
  }

  function onRequest({ id: requestId, method, params }) {
    if (disposed || !attached || !PROMPTS.has(method) || params?.session_id !== liveId) return;
    reduce({ type: 'serverRequest.prompt', payload: { request: { id: requestId, method, params } } });
    emit();
  }

  function showPrompts(reply) {
    const covered = new Set();
    for (const request of Array.isArray(reply?.open_requests) ? reply.open_requests : []) {
      if (!PROMPTS.has(request?.method) || request.params?.session_id !== liveId) continue;
      covered.add(request.method);
      reduce({ type: 'serverRequest.prompt', payload: { snapshot: true, request } });
    }
    const approval = !covered.has('approval') && reply?.pending_approval;
    const clarify = !covered.has('clarify') && reply?.pending_clarify;
    if (approval || clarify) reduce({ type: 'prompt.pending', payload: { approval: approval || null, clarify: clarify || null } });
  }

  function connection(next) {
    if (next === 'closed' || next === 'error') {
      syncing = null;
      early = null;
      attached = false;
      caughtUp = false;
      held = null;
      clearTimeout(retryTimer);
    }
    reduce({ type: 'connection', payload: next });
    emit();
    if (next === 'open') void sync();
  }

  // ── Writing ─────────────────────────────────────────────────────────────
  /** Create the chat in Hermes. `make` resolves to the session.create reply. */
  function start(make) {
    creating ||= (async () => {
      const made = await make();
      if (disposed || !made) return null;
      const reply = made.result;
      const owner = ownerOf(reply, null, profile);
      if (owner) bindings.set(`${profile}\u0000${reply.session_id}`, owner);
      if (!owner) throw failure('Session identity could not be verified. Retry creating this chat.', 'identity');
      liveId = reply.session_id;
      storedId = owner;
      attached = caughtUp = verified = opened = true;
      hasMore = false;
      const info = reply.info || {};
      reduce({ type: 'session.bound', payload: { liveSessionId: liveId, storedSessionId: storedId, title: info.title || 'New chat',
        model: info.model, provider: info.provider, reasoningEffort: info.reasoning_effort, reasoningWire: info.reasoning_effort_wire } });
      reduce({ type: 'history.loaded', payload: { messages: [], fresh: true } });
      onOpened?.(storedId, null);
      emit();
      return made;
    })().finally(() => { creating = null; });
    return creating;
  }

  const newMessage = (text, input, attachments = []) => {
    const unique = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    return { id: `user-${unique}`, turnId: `turn-${unique}`, text, input, attachments, at: new Date().toISOString(),
      after: Math.max(0, ...timeline.rows.map(row => row.id).filter(isRowId)) };
  };

  /**
   * Show a message and hand it to Hermes. Throws when Hermes refused it.
   * @returns {Promise<{ id: string, uncertain?: boolean }>}
   */
  async function send({ text, input, attachments, image = false, submit }) {
    if (!isReady() || !online()) throw new Error('Not connected to Hermes; message not sent.');
    const message = newMessage(text, input, attachments);
    timeline.setSent(message);
    reduce({ type: 'user.message', payload: { id: message.id, text, attachments, turnId: message.turnId } });
    emit();
    const update = change => {
      if (timeline.sent?.id === message.id) timeline.setSent(change && { ...timeline.sent, ...change });
      emit();
    };
    let receipt;
    try {
      receipt = await submit(liveId);
      if (receipt?.status === 'rejected') throw Object.assign(new Error('Hermes rejected this turn.'), { preTurnRejected: true });
    } catch (error) {
      const refused = error?.preTurnRejected || [...REFUSED, ...(image ? REFUSED_IMAGE : [])].includes(error?.code);
      if (refused && !timeline.sent?.turn) {
        reduce({ type: 'user.refused', payload: { id: message.id } });
        update(null);
        throw error;
      }
      reduce({ type: 'user.uncertain', payload: { id: message.id } });
      update({ uncertain: true });
      void sync();
      return { id: message.id, uncertain: true };
    }
    update({ accepted: true, ...(isRowId(receipt?.user_row_id) ? { rowId: receipt.user_row_id } : {}),
      // It runs after the turn now in progress, so that one is not its answer.
      ...(receipt?.status === 'queued' ? { turn: null } : {}) });
    return { id: message.id };
  }

  /** Add to a busy chat: after this turn (`queue`) or within it (`steer`). */
  async function sendBusy(action, text) {
    try {
      return classifyBusyResult(action, action === 'queue'
        ? await runtime.prompt.submit(liveId, text, { queued: true, profile })
        : await runtime.sessions.steer(liveId, text));
    } catch (error) {
      return classifyBusyError(error);
    }
  }

  /**
   * Replace the chat from one of your messages on. Leave `text` out to
   * regenerate. Resolves to a notice when nothing certain was replaced.
   */
  async function rewind(rowId, text) {
    const find = () => {
      const { edit, regenerate } = rewindActions(shown.messages);
      return text === undefined ? (regenerate?.rowId === rowId ? regenerate : null)
        : [...edit.values()].find(target => target.rowId === rowId);
    };
    const gone = 'This message can no longer be changed. Reopen the chat and check it.';
    const stale = 'This chat was out of date, so nothing was replaced. Check it and try again.';
    if (runtime.historyRewrite !== true) throw new Error('Editing and regenerating are not enabled for this Hermes gateway.');
    const target = find();
    if (!target || !isReady()) throw new Error(gone);
    const input = text === undefined ? target.replay : String(text).trim();
    if (!input) throw new Error('Enter a message to send.');
    // Another device may have added turns that Hermes would drop too.
    let page;
    let moved = false;
    try {
      // Compression can have carried the chat on under a new ID. Unlike opening,
      // a rewrite does not go ahead when that cannot be checked.
      const tip = (await runtime.sessions.getLatestDescendant(storedId))?.session_id;
      moved = Boolean(tip) && tip !== storedId && !findBranchMarker((await runtime.sessions.get(tip))?.model_config);
      // Hermes answers a read of the old ID under the new one, so do not read it.
      if (!moved) {
        page = await readLatest();
        if (page.hasMore && !page.rows.some(row => row.id === rowId)) page = await readLatest(SHOWN);
      }
    } catch (error) {
      if (isDenied(error)) deny();
      throw new Error(`Could not check this chat with Hermes, so nothing was changed. ${error?.message || ''}`.trim());
    }
    if (disposed || side.running || timeline.turn) throw new Error('The chat changed. Check it and try again.');
    if (moved) {
      await refresh();
      return stale;
    }
    if (hasUnseenTurns(page.rows, shown.messages, rowId)) {
      await sync();
      return stale;
    }
    const now = find();
    if (!now) throw new Error(gone);
    if (!isReady() || !online()) throw new Error('Not connected to Hermes, so nothing was changed.');
    let receipt = null;
    try {
      receipt = await runtime.prompt.submit(liveId, input, {
        truncate_before_row_id: rowId, confirm_truncate: true,
        ...(now.later > 0 ? { confirm_deep_truncate: true } : {}),
        ...(now.first ? { confirm_empty_truncate: true } : {}),
      });
    } catch (error) {
      if (isRewindRefusal(error)) throw new Error(`Hermes did not change this chat: ${error.message}`);
    }
    if (receipt?.status === 'rejected') throw new Error('Hermes did not change this chat.');
    await copies.remove(profile, storedId);
    if (receipt?.status !== 'streaming') {
      // The reply was lost or unreadable. Sending again could run it twice.
      await sync();
      return 'The result is unknown. Check the conversation before trying again.';
    }
    const message = newMessage(input, input);
    if (!timeline.rows.some(row => row.id === receipt.user_row_id)) {
      timeline.rewind(rowId, { ...message, accepted: true, rowId: isRowId(receipt.user_row_id) ? receipt.user_row_id : null });
    }
    if (!side.running) reduce({ type: 'user.message', payload: { id: message.id, text: input, turnId: message.turnId } });
    emit();
    // Hermes can renumber the rows it kept.
    void sync();
    return '';
  }

  /** The saved answer to a message sent from here, once its turn has ended. */
  function replyTo(messageId) {
    if (disposed) throw new Error('Chat session changed before Hermes finished');
    if (timeline.turn || timeline.sent || timeline.finished.length) return null;
    const at = timeline.rows.findIndex(row => timeline.keyOf(row.id) === messageId);
    if (at < 0) return null;
    const rest = timeline.rows.slice(at + 1);
    const next = rest.findIndex(row => row.role === 'user' && !row.display_kind);
    if (next >= 0) throw new Error('The voice request was superseded');
    return rest.findLast(row => row.role === 'assistant' && typeof row.content === 'string' && row.content.trim() && !row.tool_calls?.length) || null;
  }

  /** Attach again and read the chat again, as after a reconnect. */
  function refresh() {
    attached = caughtUp = false;
    emit();
    return sync();
  }

  /** Run one thing the user asked for. The caller has checked `free`. */
  async function run(kind, work) {
    doing = kind;
    emit();
    try { return await work(); } finally { doing = ''; emit(); }
  }

  open();

  return {
    key, runtime, profile, sync, refresh, run, start, send, sendBusy, rewind, replyTo, onEvent, onRequest, connection,
    get id() { return storedId; },
    get liveId() { return liveId; },
    get ready() { return isReady(); },
    /** Nothing is in progress, and the chat is new or caught up. */
    get free() { return !disposed && !doing && (!storedId || isReady()); },
    get disposed() { return disposed; },
    get side() { return side; },
    getSnapshot: () => snapshot,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    /** Update anything apart from the transcript. */
    dispatch(action) { if (!disposed) { reduce(action); emit(); } },
    /** Show a line under the message box. */
    note(message) { notice = message || ''; emit(); },
    owns: sessionId => Boolean(sessionId) && [id, storedId, targetId, liveId].includes(sessionId),
    /** Resolves once a chat being opened or reconnected is usable, or has failed. */
    async settled() { while (!disposed && syncing && !isReady()) await syncing.done; },
    dispose() {
      disposed = true;
      clearTimeout(retryTimer);
      listeners.clear();
    },
  };
}
