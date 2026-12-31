/**
 * Hermes implementation of the WorkDash agent-runtime contract.
 *
 * The ONLY module in WorkDash that should name Hermes RPC methods.
 * Composes the existing Hermes building blocks rather than absorbing them:
 * transport (gatewayClient.js), REST (api.js), reconnect diagnostics
 * (reconnect.js). Owns bootstrap/token resolution and the gateway client
 * instance.
 *
 * Profiles/Bots select a runtime, not a session option:
 *
 *   const builder = createHermesRuntime({ profile: 'builder' });
 *   await builder.connect();
 *   await builder.sessions.create();
 */

import {
  clearHermesBootstrapCache,
  deleteSession,
  fetchHermesBootstrap,
  getLatestDescendant,
  getLatestSessionMessages,
  getSession,
  getSessionMessages,
  listManagedFiles,
  listSessions,
  managedFileDownloadUrl,
  readManagedFile,
  renameSession,
  searchSessions,
} from '@/lib/hermes/api';
import { HermesGatewayClient } from '@/lib/hermes/gatewayClient';
import { formatCloseDiagnostic } from '@/lib/hermes/reconnect';

/**
 * Normalize a `profiles.list` / `/api/profiles` payload to the picker shape.
 * Accepts either `{ profiles: [...] }` or a bare array.
 * @param {any} payload
 */
export function normalizeProfileRows(payload) {
  const rows = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.profiles)
      ? payload.profiles
      : [];
  return rows.map((row) => ({
    name: row.name ?? '',
    displayName: row.display_name || row.name || '',
    isDefault: Boolean(row.is_default),
    model: row.model ?? '',
    provider: row.provider ?? '',
    description: row.description ?? '',
  }));
}

export const REWRITE_OFF = 'Editing and regenerating are not enabled for this Hermes gateway.';

/**
 * @param {{
 *   profile?: string,
 *   basePath?: string,
 *   bootstrapProvider?: { fetch: Function, clear?: Function },
 *   gatewayFactory?: () => object,
 * }} [options]
 */
export function createHermesRuntime({
  profile = '',
  basePath = '',
  bootstrapProvider = {
    fetch: fetchHermesBootstrap,
    clear: clearHermesBootstrapCache,
  },
  gatewayFactory = () => new HermesGatewayClient(),
} = {}) {
  const descriptor = {
    id: profile ? `hermes:${profile}` : 'hermes',
    provider: 'hermes',
    ...(profile ? { profile } : {}),
    ...(basePath ? { endpoint: basePath } : {}),
  };

  let client = null;
  let connectionGeneration = 0;
  let connecting = null;
  let cancelConnect = null;
  // From the latest bootstrap: may this gateway be asked to replace history?
  let historyRewrite = false;

  // descriptor.profile is the single source of truth for which Hermes profile
  // this runtime addresses. It is injected into every WS/REST call so the
  // public contract never carries a caller-supplied profile (one runtime =
  // one profile). Empty string means the default profile → param omitted.
  function profileParams() {
    return descriptor.profile ? { profile: descriptor.profile } : {};
  }

  function ensureClient() {
    if (!client) client = gatewayFactory();
    return client;
  }

  function connect() {
    const generation = connectionGeneration;
    const gateway = ensureClient();
    if (gateway.connectionState === 'open') return Promise.resolve(gateway);
    if (connecting) return connecting;

    // Always re-resolve credentials before (re)connecting so a rotated
    // dashboard token is picked up without a page reload.
    const cancelled = new Promise((_, reject) => { cancelConnect = () => reject(new Error('Connection cancelled')); });
    const attempt = (async () => {
      bootstrapProvider.clear?.();
      const bootstrap = await bootstrapProvider.fetch({ force: true });
      if (generation !== connectionGeneration) throw new Error('Connection cancelled');
      historyRewrite = bootstrap.historyRewrite === true;
      if (gateway.connectionState !== 'open') {
        await gateway.connectWithToken({ token: bootstrap.token, basePath: basePath || bootstrap.basePath });
      }
      if (generation !== connectionGeneration) throw new Error('Connection cancelled');
      return gateway;
    })();
    const shared = Promise.race([attempt, cancelled]).finally(() => {
      if (connecting === shared) { connecting = null; cancelConnect = null; }
    });
    connecting = shared;
    return shared;
  }

  function disconnect() {
    connectionGeneration += 1;
    cancelConnect?.();
    connecting = null;
    cancelConnect = null;
    client?.close();
  }

  const runtime = {
    descriptor,

    connect,
    disconnect,

    get historyRewrite() {
      return historyRewrite;
    },

    get connectionState() {
      return client?.connectionState ?? 'idle';
    },

    onConnectionState(handler) {
      return ensureClient().onState(handler);
    },

    onEvent(handler) {
      return ensureClient().onAny(handler);
    },

    /**
     * Subscribe to server→client JSON-RPC requests (protocol v7 blocking
     * prompts: `approval`, `clarify`, `sudo`, `secret`, …). The handler
     * receives `{id, method, params}` and answers by returning a result
     * object (awaited); returning `undefined` leaves the request for another
     * handler, and with no handler at all the client replies -32601.
     * @param {(request: {id: string, method: string, params: object}) => (object|Promise<object|undefined>|undefined)} handler
     */
    onServerRequest(handler) {
      return ensureClient().onServerRequest(handler);
    },

    /**
     * Answer an open server→client request outside the dispatch (the user
     * acted on the card). Returns false when the socket can't carry it.
     * @param {string} requestId
     * @param {object} result
     */
    answerServerRequest(requestId, result) {
      return ensureClient().answerServerRequest(requestId, result);
    },

    /** @returns {string} formatted close code/reason for diagnostics */
    lastCloseDiagnostic() {
      return formatCloseDiagnostic(client?.lastCloseInfo);
    },

    activity: {
      roster({ signal, timeoutMs = 5000 } = {}) {
        return ensureClient().request('subagent.roster', profileParams(), timeoutMs, signal);
      },
      // Per-session live children (registry snapshot). Only answers for a
      // transport-attached session; callers degrade silently otherwise.
      list(sessionId, { signal, timeoutMs = 5000 } = {}) {
        return ensureClient().request('subagent.list', { session_id: sessionId, ...profileParams() }, timeoutMs, signal);
      },
    },

    sessions: {
      /**
       * @param {{ source?: string, model?: string, provider?: string }} [opts]
       *   `model`/`provider` pin a per-session override at creation (used to
       *   apply a pending composer model once the first session lands).
       * @returns {Promise<{ session_id: string, stored_session_id?: string, info?: object }>}
       */
      async create(opts = {}) {
        const { source, model, provider, reasoning_effort } = opts;
        return ensureClient().request('session.create', {
          source: source ?? 'workdash',
          ...(model ? { model } : {}),
          ...(model && provider ? { provider } : {}),
          ...(reasoning_effort ? { reasoning_effort } : {}),
          ...profileParams(),
        });
      },

      /**
       * Bind a live session over WS. The RPC history projection lacks DB ids,
       * so callers reconcile via sessions.getMessages().
       */
      resume(sessionId, { omitMessages = false } = {}) {
        return ensureClient().request('session.resume', {
          session_id: sessionId,
          ...(omitMessages ? { omit_messages: true } : {}),
          ...profileParams(),
        });
      },

      /** Events after `lastSeen` from the session's log, each with its `seq`. */
      eventsSince(sessionId, lastSeen) {
        return ensureClient().request('session.events.since', { session_id: sessionId, last_seen: lastSeen });
      },

      interrupt(sessionId) {
        return ensureClient().request('session.interrupt', {
          session_id: sessionId,
          ...profileParams(),
        });
      },

      /** Steer the active turn without interrupting it. */
      steer(sessionId, text) {
        return ensureClient().request('session.steer', {
          session_id: sessionId,
          text,
          ...profileParams(),
        });
      },

      /**
       * One-shot usage snapshot (live or last-turn totals for a reattached
       * agent). The ~1/s `session.usage` events only run mid-turn; this fills
       * the gap on resume. Returns the snapshot object directly.
       */
      usage(sessionId) {
        return ensureClient().request('session.usage', {
          session_id: sessionId,
          ...profileParams(),
        });
      },

      list(opts) {
        return listSessions({ ...opts, ...profileParams() });
      },

      search(query) {
        return searchSessions(query, profileParams());
      },

      get(sessionId) {
        return getSession(sessionId, profileParams());
      },

      /** Compression continuations branch the session id; resolve the tip. */
      getLatestDescendant(sessionId) {
        return getLatestDescendant(sessionId, profileParams());
      },

      getMessages(sessionId, opts) {
        return getSessionMessages(sessionId, { ...opts, ...profileParams() });
      },

      getLatestMessages(sessionId, opts = {}) {
        return getLatestSessionMessages(sessionId, { ...opts, ...profileParams() });
      },

      rename(sessionId, title) {
        return renameSession(sessionId, { title }, profileParams());
      },

      delete(sessionId) {
        return deleteSession(sessionId, profileParams());
      },
    },

    prompt: {
      submit(sessionId, text, extras = {}) {
        // The one way out for a rewrite, so an unverified gateway never gets one.
        if (!historyRewrite && Object.keys(extras).some(key => /^(truncate_|confirm_)/.test(key))) {
          return Promise.reject(Object.assign(new Error(REWRITE_OFF), { code: 4029 }));
        }
        return ensureClient().request('prompt.submit', {
          session_id: sessionId,
          text,
          ...extras,
        });
      },

      attachImage(sessionId, { content_base64, filename }) {
        return ensureClient().request('image.attach_bytes', { session_id: sessionId, content_base64, filename });
      },

      async submitImages(sessionId, text, images) {
        let receipt;
        try {
          receipt = await ensureClient().request('prompt.submit_images', {
            session_id: sessionId, text, images,
          });
        } catch (error) {
          if (error?.code === -32601) throw Object.assign(new Error('Image submission is unavailable on this gateway.'), { code: -32601 });
          if (typeof error?.code === 'number') throw error;
          throw new Error('Image submission outcome is unknown. Check the conversation before retrying.');
        }
        if (receipt?.status === 'rejected') throw Object.assign(new Error('Hermes rejected this image turn.'), { preTurnRejected: true });
        if (receipt?.status !== 'streaming') {
          throw new Error('Image submission acknowledgement is unknown. Check the conversation before retrying.');
        }
        return receipt;
      },

      respondApproval(sessionId, choice) {
        return ensureClient().request('approval.respond', {
          session_id: sessionId,
          choice,
        });
      },

      /**
       * Answer a clarify prompt. Batch (multi-question) clarify resolves one
       * question per call — pass `questionId` so the gateway locks that
       * answer in-place until every question is answered.
       * @param {string} sessionId
       * @param {string} requestId
       * @param {string} answer
       * @param {string} [questionId] batch clarify question id (qid)
       */
      respondClarify(sessionId, requestId, answer, questionId) {
        return ensureClient().request('clarify.respond', {
          session_id: sessionId,
          request_id: requestId,
          answer,
          ...(questionId ? { question_id: questionId } : {}),
        });
      },

      /**
       * @param {'sudo'|'secret'} kind
       */
      respondSecret(sessionId, kind, requestId, value) {
        const gateway = ensureClient();
        if (kind === 'sudo') {
          return gateway.request('sudo.respond', {
            session_id: sessionId,
            request_id: requestId,
            password: value,
          });
        }
        return gateway.request('secret.respond', {
          session_id: sessionId,
          request_id: requestId,
          value,
        });
      },
    },

    commands: {
      mcpStatus() {
        return ensureClient().request('mcp.servers.status', profileParams());
      },
      mcpTools(name) {
        return ensureClient().request('mcp.servers.test', { name, ...profileParams() });
      },

      /** Full slash-command catalog for autocomplete. */
      catalog(sessionId) {
        return ensureClient().request('commands.catalog', {
          ...(sessionId ? { session_id: sessionId } : {}),
          ...profileParams(),
        });
      },

      /** Parse/validate a command string without executing it. */
      resolve(name) {
        return ensureClient().request('command.resolve', { name, ...profileParams() });
      },

      /**
       * Execute a slash command in a session and mirror its side effects on the
       * live agent, e.g. exec({ sessionId, command: '/model claude-sonnet-4' }).
       * This is the path `/model` (and other side-effecting slashes) take: the
       * gateway runs it and re-emits `session.info`, so the client's canonical
       * model reflects the change. Model switching is a command in Hermes, not a
       * dedicated RPC.
       */
      exec({ sessionId, command }) {
        return ensureClient().request('slash.exec', {
          session_id: sessionId,
          command,
        });
      },

      /**
       * Dispatch a quick/plugin/bundle/skill command by name+arg.
       * (Side-effecting built-ins like `/model` go through exec(), not this.)
       */
      dispatch({ sessionId, name, arg = '' }) {
        return ensureClient().request('command.dispatch', {
          session_id: sessionId,
          name,
          arg,
          ...profileParams(),
        });
      },
    },

    config: {
      async setReasoning(sessionId, level) {
        if (typeof sessionId !== 'string' || !sessionId.trim() ||
            !['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(level)) {
          throw new Error('A live session and valid reasoning level are required.');
        }
        const result = await ensureClient().request('config.set', {
          session_id: sessionId, key: 'reasoning', value: level, scope: 'session', ...profileParams(),
        });
        if (result?.key !== 'reasoning' || result.value !== level) {
          throw new Error('Hermes did not acknowledge the reasoning change.');
        }
        return result;
      },

      /**
       * Session-scoped config key set. Model switches can reply with a
       * confirmation request or be queued for the next turn.
       */
      set(sessionId, key, value, extras = {}) {
        return ensureClient().request('config.set', {
          session_id: sessionId,
          key,
          value,
          ...profileParams(),
          ...extras,
        });
      },
    },

    models: {
      /** Available models for the picker (profile-scoped on the server). */
      options(opts = {}) {
        return ensureClient().request('model.options', {
          refresh: Boolean(opts.refresh),
          ...profileParams(),
        });
      },
    },

    profiles: {
      /**
       * Enumerate Hermes profiles this deployment exposes. Returns the launch
       * "default" profile even when no named profiles exist.
       * @returns {Promise<Array<{
       *   name: string, displayName: string, isDefault: boolean,
       *   model: string, provider: string, description: string,
       * }>>}
       */
      async list() {
        const result = await ensureClient().request('profiles.list', {});
        return normalizeProfileRows(result);
      },
    },

    files: {
      list(path) {
        return listManagedFiles(path);
      },

      read(path) {
        return readManagedFile(path);
      },

      downloadUrl(path) {
        return managedFileDownloadUrl(path);
      },
    },
  };

  return runtime;
}
