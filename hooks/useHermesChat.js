'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import { createHermesRuntime } from '@/lib/agents/hermesRuntime';
import { chatReducer, createInitialChatState } from '@/lib/hermes/chatReducer';
import { sessionReadinessReducer } from '@/lib/hermes/sessionReadiness';
import { runExtensionCommand } from '@/lib/hermes/extensionCommands';
import { parseChatInput, selectRunStatus } from '@/lib/hermes/commandStatus';
import { createCommandCatalogCache } from '@/lib/hermes/commandCatalogCache';
import { submitTurn } from '@/lib/hermes/submitTurn';
import { busyPendingForView, releaseBusyPending, runBusyInput } from '@/lib/hermes/busyInput';
import { consumeOriginDraft, supersededSubmissionError } from '@/lib/hermes/submissionOwnership';
import { prepareAttachments } from '@/lib/hermes/attachments';
import { flushCompletedTranscript, reconcileTranscript } from '@/lib/hermes/transcriptSync';
import { canonicalCommitMatches, canonicalRefreshEligible, createIdleCanonicalRefresh } from '@/lib/hermes/idleCanonicalRefresh';
import { fetchCanonicalRestSnapshot, findCanonicalVoiceReply, voiceTurnOwnership } from '@/lib/hermes/canonicalRefresh';
import { createSessionTransitions } from '@/lib/hermes/sessionTransitions';
import { resolveResumeTarget } from '@/lib/hermes/resumeTarget';
import {
  createSessionWithModel,
  findModelSelection,
} from '@/lib/hermes/modelSwitch';
import {
  loadDraft,
  loadDraftStrict,
  clearDraftStrict,
  loadPanelState,
  saveDraft,
  savePanelState,
} from '@/lib/hermes/panelState';
import { getLocalStore } from '@/lib/cache/localStore';
import { readTranscript, writeTranscript } from '@/lib/cache/hermesCache';
import { markSync } from '@/lib/cache/diagnostics';
import { useHermesConnection } from './useHermesConnection';
import { useHermesSessions } from './useHermesSessions';
import { useHermesProfiles } from './useHermesProfiles';
import { useHermesModels } from './useHermesModels';
import { useNativeActivity } from './useNativeActivity';

/**
 * Facade for the Hermes chat workspace: owns the centralized chat reducer and
 * active-session orchestration (create/resume/send/prompt responses/drafts),
 * composing connection lifecycle (useHermesConnection) and session list
 * lifecycle (useHermesSessions). The returned shape is the public contract
 * consumed by ChatWorkspace.
 */
export function useHermesChat() {
  const [state, dispatch] = useReducer(
    chatReducer,
    undefined,
    () => ({ ...createInitialChatState(), taskStatusProfile: loadPanelState().hermesProfile || '' }),
  );
  const [draft, setDraft] = useState('');
  const draftRevisionRef = useRef(0);
  const [commandNotice, setCommandNotice] = useState('');
  const sendLockRef = useRef(false);
  const busyCanonicalScopeRef = useRef(null);
  const canonicalRefreshDriverRef = useRef(null);
  const pendingCanonicalCommitRef = useRef(null);
  const canonicalAliveRef = useRef(false);
  const canonicalEpochRef = useRef(0);
  const [canonicalRefreshSignal, setCanonicalRefreshSignal] = useState(0);
  const [busyPending, setBusyPending] = useState(null);
  const catalogCacheRef = useRef(null);
  if (!catalogCacheRef.current) catalogCacheRef.current = createCommandCatalogCache();
  const [catalogResult, setCatalogResult] = useState(null);
  const [catalogRevision, setCatalogRevision] = useState(0);
  const modelsApiRef = useRef(null);

  // Profile selects a runtime instance (one runtime = one Hermes profile). The
  // map caches an instance per profile; only the active one is ever connected,
  // because the connection effect disconnects the previous runtime on swap.
  const [profileName, setProfileName] = useState(
    () => loadPanelState().hermesProfile || '',
  );
  const [pendingModel, setPendingModel] = useState(null);
  const pendingModelRef = useRef(null);
  useEffect(() => {
    pendingModelRef.current = pendingModel;
  }, [pendingModel]);

  const runtimesRef = useRef(new Map());
  const getRuntime = useCallback((profile) => {
    const key = profile || '';
    const cache = runtimesRef.current;
    if (!cache.has(key)) cache.set(key, createHermesRuntime({ profile: key }));
    return cache.get(key);
  }, []);
  const runtime = useMemo(
    () => getRuntime(profileName),
    [getRuntime, profileName],
  );
  const profile = runtime.descriptor.profile || '';
  const liveAliasesRef = useRef({});
  if (state.liveSessionId && state.storedSessionId && state.liveSessionId !== state.storedSessionId) {
    liveAliasesRef.current[state.liveSessionId] = state.storedSessionId;
  }
  const nativeActivity = useNativeActivity(runtime, state.connectionState, {
    liveSessionId: state.liveSessionId,
    storedSessionId: state.storedSessionId,
    aliases: liveAliasesRef.current,
  });
  const busyViewRef = useRef({ runtime, profile });
  busyViewRef.current = { runtime, profile };

  const stateRef = useRef(state);
  const resumeSessionRef = useRef(null);
  const sessionGenRef = useRef(0);
  // True while a session switch (resume/create) is in flight: sendMessage and
  // sendLiveTurn refuse to run, and the composer is disabled, so a typed
  // message can never land in the session being left.
  const switchingRef = useRef(false);
  const [switchOwner, dispatchReadiness] = useReducer(sessionReadinessReducer, null);
  // Default model for sessions created without an explicit picker choice: the
  // fast tier (resolved in useHermesModels below). Ref because createSession
  // is defined before that hook runs; synced via effect.
  const defaultModelRef = useRef(null);
  // Stable settle handle for sends: resolves when an in-flight model switch
  // finishes, so a submitted turn always runs on the picked model. Declared
  // with the other refs; synced from modelsApi via effect below.
  const settleModelSwitchRef = useRef(null);
  // True while the model catalog / tier registry is still loading. createSession
  // waits (bounded) on this so a fresh page's first message deterministically
  // gets the fast default instead of silently staying on the profile default.
  const modelsLoadingRef = useRef(true);
  // Generation boundary for profile switches: every async continuation
  // captures the current profile generation and abandons work if it changed.
  const profileGenRef = useRef(0);
  const [sessionTransitions] = useState(() => createSessionTransitions({
    sessionGenRef, switchingRef, dispatch, dispatchReadiness,
    getState: () => stateRef.current,
    restoreDraft: (key) => setDraft(loadDraft(key)),
  }));
  const transcriptWriteTimer = useRef(null);
  const cacheStoreRef = useRef(null);

  const cacheStore = useCallback(() => {
    if (!cacheStoreRef.current) cacheStoreRef.current = getLocalStore();
    return cacheStoreRef.current;
  }, []);

  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  // Re-seed the child registry whenever this client (re)attaches to a live
  // session: reconnects that missed `subagent.*` frames would otherwise keep
  // showing ghosts until the next explicit switch.
  useEffect(() => {
    if (state.connectionState !== 'open' || !state.liveSessionId || state.switching) return undefined;
    let active = true;
    const baseline = stateRef.current.delegations || [];
    const liveSessionId = state.liveSessionId;
    const generation = sessionGenRef.current;
    runtime.activity.list(liveSessionId)
      .then((result) => {
        if (active && generation === sessionGenRef.current && Array.isArray(result?.subagents)) {
          dispatch({ type: 'delegations.hydrate', payload: { liveSessionId, baseline, subagents: result.subagents } });
        }
      })
      .catch(() => { /* no transport-attached record — events + roster still cover */ });
    return () => { active = false; };
  }, [runtime, profile, state.connectionState, state.liveSessionId, state.switching]);

  const getCanonicalView = useCallback(() => {
    const current = stateRef.current;
    return { ...busyViewRef.current, profileGen: profileGenRef.current,
      sessionGen: sessionGenRef.current, liveSessionId: current.liveSessionId,
      storedSessionId: current.storedSessionId, switching: switchingRef.current,
      blocked: !canonicalAliveRef.current || sendLockRef.current || modelsApiRef.current?.switching !== false,
      state: current };
  }, []);
  if (!canonicalRefreshDriverRef.current) {
    canonicalRefreshDriverRef.current = createIdleCanonicalRefresh({
      getView: getCanonicalView, getMarker: () => busyCanonicalScopeRef.current,
      onReady: (metadata) => {
        if (!canonicalAliveRef.current) return;
        pendingCanonicalCommitRef.current = metadata;
        dispatch(metadata.action);
      },
      onDeferred: () => {
        if (canonicalAliveRef.current) setCommandNotice('Reopen the chat and check its history before sending again.');
      },
    });
  }
  useEffect(() => {
    canonicalAliveRef.current = true;
    canonicalRefreshDriverRef.current.activate();
    return () => {
      canonicalAliveRef.current = false;
      canonicalEpochRef.current += 1;
      canonicalRefreshDriverRef.current.dispose();
    };
  }, []);

  const getActiveSessionIds = useCallback(() => {
    const current = stateRef.current;
    return [current.liveSessionId, current.storedSessionId];
  }, []);

  const sessionsApi = useHermesSessions({
    runtime,
    cacheStore,
    profile,
    getActiveSessionIds,
  });

  useEffect(() => {
    if (state.connectionState !== 'open') return undefined;
    let alive = true;
    const sessionId = state.liveSessionId || '';
    catalogCacheRef.current.load(runtime, sessionId).then((catalog) => {
      if (alive) setCatalogResult({ runtime, sessionId, revision: catalogRevision, catalog });
    });
    return () => { alive = false; };
  }, [runtime, state.connectionState, state.liveSessionId, catalogRevision]);

  const commandCatalog = state.connectionState === 'open' && catalogResult?.runtime === runtime &&
    catalogResult.sessionId === (state.liveSessionId || '') && catalogResult.revision === catalogRevision
    ? catalogResult.catalog : null;

  const handleConnectionState = useCallback((connectionState) => {
    catalogCacheRef.current.invalidate(runtime);
    if (connectionState === 'open') {
      setCatalogRevision((revision) => revision + 1);
      if (busyViewRef.current.runtime === runtime) setCanonicalRefreshSignal((value) => value + 1);
    }
    dispatch({ type: 'connection', payload: connectionState });
  }, [runtime, setCatalogRevision, setCanonicalRefreshSignal]);

  const handleGatewayEvent = useCallback(
    (event) => {
      modelsApiRef.current?.handleModelEvent(event);
      if (event?.type === 'skills.changed' || event?.type === 'commands.catalog.changed' || event?.type === 'catalog.changed') {
        catalogCacheRef.current.invalidate(runtime);
        setCatalogRevision((revision) => revision + 1);
      }
      if (event?.type === 'message.complete' && event.session_id &&
          event.session_id === stateRef.current.liveSessionId &&
          busyViewRef.current.runtime === runtime && busyViewRef.current.profile === profile) {
        setCanonicalRefreshSignal((value) => value + 1);
      }
      dispatch({ type: 'event', payload: event });
      // Write-through: snapshot the transcript when a turn completes
      // (debounced — streaming deltas never hit the cache). Gateway events
      // arrive as {type, payload, session_id} (frame.params) — there is no
      // `.params` on the dispatched shape; gate on the open session so another
      // session's completion can't snapshot this view mid-turn.
      if (
        event?.type === 'message.complete' &&
        (!event.session_id ||
          !stateRef.current.liveSessionId ||
          event.session_id === stateRef.current.liveSessionId)
      ) {
        if (transcriptWriteTimer.current)
          clearTimeout(transcriptWriteTimer.current);
        const scope = {
          runtime, profile, profileGen: profileGenRef.current, sessionGen: sessionGenRef.current,
          liveSessionId: stateRef.current.liveSessionId, storedSessionId: stateRef.current.storedSessionId,
        };
        transcriptWriteTimer.current = setTimeout(() => {
          transcriptWriteTimer.current = null;
          flushCompletedTranscript(scope, getCanonicalView(), cacheStore).catch(() => {
            // The transcript cache is best effort. Reopening fetches saved history.
          });
        }, 2000);
      }
    },
    [cacheStore, getCanonicalView, profile, runtime, setCatalogRevision, setCanonicalRefreshSignal],
  );

  const getSessionSnapshot = useCallback(
    () => ({
      storedSessionId: stateRef.current.storedSessionId,
      running: stateRef.current.running,
    }),
    [],
  );

  // After (re)connect: refresh the profile-scoped list, and if a profile switch
  // is pending, reopen that profile's most recent session (or stay in new-chat).
  const refreshSessions = sessionsApi.refreshSessions;
  const handleConnected = useCallback(() => sessionTransitions.onConnected(
    refreshSessions,
    () => runtime.sessions.list({ limit: 50, order: 'recent' }),
    (id) => resumeSessionRef.current?.(id),
  ), [refreshSessions, runtime, sessionTransitions]);

  const connection = useHermesConnection({
    runtime,
    cacheStore,
    onConnectionState: handleConnectionState,
    onEvent: handleGatewayEvent,
    getSnapshot: getSessionSnapshot,
    resumeSessionRef,
    onConnected: handleConnected,
  });
  const { bootstrapError: connectionBootstrapError, ensureConnected } =
    connection;
  const {
    sessions,
    sessionsLoading,
    sessionsError,
    query,
    setQuery,
    renameSession: renameSessionInList,
    removeSession: removeSessionFromList,
  } = sessionsApi;

  const createSession = useCallback(async () => {
    const transition = sessionTransitions.begin();
    const draftRevision = draftRevisionRef.current;
    try {
      await ensureConnected();
      if (!transition.isCurrent()) return null;
      // Explicit picker choice wins; otherwise the chat default (fast tier).
      // Fresh page → first message can race the catalog/tier load; without a
      // resolved default no post-bind switch runs and the chat silently stays
      // on the profile default. Wait briefly for the catalog to settle; if it
      // never does (e.g. the tier fetch failed), proceed rather than block.
      if (!pendingModelRef.current) {
        const deadline = Date.now() + 2500;
        while (
          !defaultModelRef.current &&
          modelsLoadingRef.current &&
          Date.now() < deadline
        ) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          if (!transition.isCurrent()) return null;
        }
      }
      // Falls back to the Hermes profile default when neither is resolved yet.
      const pending = pendingModelRef.current || defaultModelRef.current;
      const created = await createSessionWithModel(runtime.sessions, pending, transition.isCurrent);
      if (!created || !transition.isCurrent()) return null;
      const { result, createdWithOverride, desiredProvider } = created;
      transition.bind({
        liveSessionId: result.session_id,
        storedSessionId: result.stored_session_id || result.session_id,
        title: result.info?.title || 'New chat',
        model: result.info?.model,
        provider: result.info?.provider,
      });
      // Some provider/model pairs only resolve in the switch RPC.
      // Use the same confirmation flow and keep any unsent draft if refused.
      let modelSwitchBlocked = null;
      if (pending?.id && (result.info?.model !== pending.id ||
          (!createdWithOverride && desiredProvider && result.info?.provider !== desiredProvider))) {
        const switched = await modelsApiRef.current.switchModel(
          { ...pending, provider: desiredProvider },
          { sessionId: result.session_id },
        );
        if (switched.status === 'failed' || switched.status === 'cancelled') {
          modelSwitchBlocked = switched.message || 'Model switch cancelled. Your message is still in the draft.';
        }
      }
      if (!transition.isCurrent()) return null;
      dispatch({ type: 'history.loaded', payload: { messages: [], fresh: true } });
      if (draftRevision === draftRevisionRef.current) setDraft(loadDraft('new'));
      if (pendingModelRef.current?.id) setPendingModel(null);
      // Sidebar cache failures must not undo a successfully created binding.
      try { await refreshSessions(); } catch { /* sidebar can refresh later */ }
      if (!transition.isCurrent()) return null;
      return { ...result, generation: transition.generation, modelSwitchBlocked };
    } catch (error) {
      transition.restore(`Could not create session — ${error?.message || error}`);
      throw error;
    } finally {
      transition.finish();
    }
  }, [
    sessionTransitions,
    ensureConnected,
    refreshSessions,
    runtime,
    setPendingModel,
  ]);

  // Rehydrate prompts the client missed while detached. `session.resume`
  // returns the open server→client requests (`open_requests`, answerable in
  // place) plus the legacy `pending_approval` / `pending_clarify` snapshots
  // (answerable via the `approval.respond` RPC only). Prefer the live srq
  // frames; fall back to the snapshots only for kinds no srq request covers.
  // Must run AFTER `history.loaded`, which clears prompt state.
  const dispatchPendingPrompts = useCallback((result, liveSessionId) => {
    const openRequests = Array.isArray(result?.open_requests)
      ? result.open_requests
      : [];
    const kindOf = (method) =>
      method === 'approval'
        ? 'approval'
        : method === 'clarify'
          ? 'clarify'
          : method === 'sudo'
            ? 'sudo'
            : method === 'secret'
              ? 'secret'
              : null;
    const covered = new Set();
    for (const request of openRequests) {
      if (!kindOf(request?.method)) continue;
      if (request?.params?.session_id !== liveSessionId) continue;
      covered.add(request.method);
      dispatch({
        type: 'serverRequest.prompt',
        payload: {
          request: {
            id: request.id,
            method: request.method,
            params: request.params || {},
          },
        },
      });
    }
    const approval = result?.pending_approval;
    const clarify = result?.pending_clarify;
    if (!approval && !clarify) return;
    dispatch({
      type: 'prompt.pending',
      payload: {
        approval: approval && !covered.has('approval') ? approval : null,
        clarify: clarify && !covered.has('clarify') ? clarify : null,
      },
    });
  }, []);

  // Protocol-v7 blocking prompts arrive as server→client JSON-RPC requests
  // (`approval`, `clarify`, `sudo`, `secret`). Claim only the ones belonging
  // to the open session (another attached client, e.g. the Hermes dashboard,
  // owns the rest); the user answers later through the card via
  // answerServerRequest. Unhandled methods MUST stay unclaimed (`undefined`):
  // an error reply (-32601) settles the request for EVERY attached client,
  // which once turned a `vault.save_login` prompt into an instant
  // `save_declined` before the dashboard could show it (2026-10-08). When
  // WorkDash is the only client, an unhandled prompt then waits out its
  // backend deadline — the acceptable cost of never stealing another surface's
  // prompt.
  useEffect(() => {
    const PROMPT_METHODS = new Set(['approval', 'clarify', 'sudo', 'secret']);
    return runtime.onServerRequest(({ id, method, params }) => {
      if (!PROMPT_METHODS.has(method)) return undefined;
      if (!stateRef.current.liveSessionId) return undefined;
      if (params?.session_id !== stateRef.current.liveSessionId) {
        return undefined;
      }
      dispatch({
        type: 'serverRequest.prompt',
        payload: { request: { id, method, params: params || {} } },
      });
      return undefined;
    });
  }, [runtime]);

  const resumeSession = useCallback(
    async (sessionId, { afterDisconnect = false, reconnect = false } = {}) => {
      const transition = sessionTransitions.begin({ reconnect });
      const { isCurrent } = transition;
      const openedAt = Date.now();
      let warm = false;
      let cached = null;
      setPendingModel(null);
      try {
        // Local-first: render the cached snapshot before any network roundtrip.
        cached = await readTranscript(cacheStore(), sessionId, profile);
        if (cached && isCurrent()) {
          warm = true;
          dispatch({
            type: 'history.loaded',
            payload: {
              messages: cached.messages,
              title: cached.title,
              fromCache: true,
            },
          });
          markSync(cacheStore(), 'agent-open', {
            warm: true,
            openMs: Date.now() - openedAt,
          });
        }

        await ensureConnected();
        if (!isCurrent()) return null;

        // Resolve to the live session tip (compression continuations branch the
        // id). resolveResumeTarget refuses delegate/branch/reset children, which
        // the REST latest-descendant endpoint does not filter — resuming one of
        // those renders the sub-agent's internal transcript and poisons the
        // parent's transcript cache via aliasing.
        const targetId = await resolveResumeTarget(sessionId, {
          getLatestDescendant: runtime.sessions.getLatestDescendant,
          getSession: runtime.sessions.get,
        });
        if (!isCurrent()) return null;

        // Bind the live session via WS. The RPC history projection lacks DB ids,
        // so we ignore result.messages here and fetch authoritative REST rows.
        const result = await runtime.sessions.resume(targetId);
        if (!isCurrent()) return null;

        const liveSessionId = result.session_id || targetId;
        const storedSessionId =
          result.stored_session_id ||
          result.info?.stored_session_id ||
          targetId;
        const title = result.info?.title || result.title || cached?.title || '';

        transition.bind({
          liveSessionId, storedSessionId, title,
          model: result.info?.model,
          provider: result.info?.provider,
          ...(typeof result.running === 'boolean' ? { running: result.running } : {}),
        });

        // One-shot usage snapshot: the ~1/s ticker only runs mid-turn, so a
        // resumed session would otherwise show nothing until the next prompt.
        // The result also seeds the baseline so live deltas stack on top of the
        // cold REST row instead of double-counting (or masking) history.
        runtime.sessions
          .usage(liveSessionId)
          .then((usage) => {
            if (!isCurrent()) return;
            dispatch({ type: 'usage.baseline', payload: usage });
            dispatch({ type: 'usage.set', payload: usage });
          })
          .catch(() => {});

        // Fetch cheap metadata, then use the integer message id cursor to decide
        // whether we can skip transfer, append a tail, or need a full replace.
        let sessionRow;
        try {
          sessionRow = await runtime.sessions.get(storedSessionId);
        } catch {
          sessionRow = null;
        }
        if (!isCurrent()) return null;
        // Cold stats: the REST row carries lifetime token/cost/count columns
        // the live usage ticker never reports (resumed + ended sessions).
        dispatch({ type: 'stats.cold', payload: sessionRow });

        const reconciliation = await reconcileTranscript({
          cached,
          sessionRow,
          storedSessionId,
          rpcMessages: result.messages,
          isCurrent,
          fetchMessages: runtime.sessions.getMessages,
        });
        if (!isCurrent()) return null;
        if (reconciliation.status === 'rpc-fallback') {
          dispatch({
            type: 'history.loaded',
            payload: {
              messages: reconciliation.messages,
              title,
              provisional: true,
              preserveActivity: true,
            },
          });
          dispatchPendingPrompts(result, liveSessionId);
          setDraft(loadDraft(storedSessionId));
          return result;
        }

        const { messages, cursor, mode: syncMode } = reconciliation;

        dispatch({
          type: 'history.loaded',
          payload: {
            messages,
            title,
            storedSessionId,
            preserveActivity: true,
          },
        });
        dispatchPendingPrompts(result, liveSessionId);

        // Authoritative snapshot replaces cache; alias under every id so the next
        // open finds it regardless of which id the sidebar supplied.
        await writeTranscript(
          cacheStore(),
          storedSessionId,
          {
            messages,
            title,
            canonicalCount: cursor.canonicalCount,
            messageCount: cursor.messageCount,
            lastMessageId: cursor.lastMessageId,
            lastActivityAt: cursor.lastActivityAt,
          },
          { aliases: [sessionId, targetId, liveSessionId], profile },
        );
        if (!isCurrent()) return null;
        markSync(cacheStore(), 'agent-open', {
          warm,
          openMs: warm ? undefined : Date.now() - openedAt,
          reconcileMs: Date.now() - openedAt,
          mode: syncMode,
        });

        if (afterDisconnect && result.running !== true) {
          dispatch({ type: 'mark.interrupted', payload: { onlyIfUnsettled: true } });
        }

        setDraft(loadDraft(storedSessionId));
        // The view and draft are already bound; sidebar refresh is nonfatal.
        try { await refreshSessions(); } catch { /* sidebar can refresh later */ }
        return result;
      } catch (error) {
        transition.restore(`Could not open session — ${error?.message || error}`);
        throw error;
      } finally {
        transition.finish();
      }
    },
    [
      cacheStore,
      sessionTransitions,
      dispatchPendingPrompts,
      ensureConnected,
      profile,
      refreshSessions,
      runtime,
      setPendingModel,
    ],
  );

  useEffect(() => {
    resumeSessionRef.current = resumeSession;
  }, [resumeSession]);

  useEffect(
    () => () => {
      if (transcriptWriteTimer.current)
        clearTimeout(transcriptWriteTimer.current);
    },
    [],
  );

  const sendMessage = useCallback(
    async (text, attachments = []) => {
      if (sendLockRef.current || switchingRef.current) throw new Error('A submission or session switch is already in progress');
      const parsed = parseChatInput(text, commandCatalog);
      if (parsed.kind === 'message' && !parsed.text && !attachments.length) return;
      sendLockRef.current = true;
      const pgen = profileGenRef.current;
      const draftRevision = draftRevisionRef.current;
      const originDraftKey = stateRef.current.storedSessionId || 'new';
      const submittedDraft = String(text || '');
      let gen = sessionGenRef.current;
      const current = () => pgen === profileGenRef.current && gen === sessionGenRef.current;
      function clearSubmittedDraft(destinationKey) {
        if (!current() || draftRevision !== draftRevisionRef.current) return;
        consumeOriginDraft({
          key: originDraftKey, snapshot: submittedDraft, revision: draftRevision,
          currentRevision: draftRevisionRef.current, current: true, load: loadDraft, save: saveDraft,
        });
        saveDraft(destinationKey || 'new', '');
        setDraft('');
      }
      try {
        setCommandNotice('');
        let promptText = parsed.text;
        const isMenu = parsed.kind === 'extension' && ['skills', 'plugins', 'mcp'].includes(parsed.name);
        if (parsed.kind !== 'message' && attachments.length) throw new Error('Remove attachments before running a command.');
        if (isMenu) {
          const result = await runExtensionCommand({ commands: runtime.commands, catalog: commandCatalog, ...parsed, current });
          if (!current()) return;
          if (result.prompt) promptText = result.prompt;
          else {
            setCommandNotice(result.notice);
            clearSubmittedDraft(originDraftKey);
            return;
          }
        }
        if (parsed.kind === 'command' || parsed.kind === 'unknown') {
          if (parsed.kind === 'unknown') throw new Error(commandCatalog
            ? 'Unknown command. Use /skills, /plugins, or /mcp to see what is available.'
            : 'Command catalog unavailable. Reconnect to load plugin and skill commands.');
          const { name, arg } = parsed;
          let notice = '';
          if (name === 'help') notice = 'Use /skills or /plugins to find a command, then type its name and request. Use /mcp to see servers and tool counts. Type // to send a literal slash.';
          else if (name === 'status') notice = selectRunStatus(stateRef.current).join(' · ');
          else if (name === 'usage') notice = stateRef.current.usage ? JSON.stringify(stateRef.current.usage, null, 2) : 'Usage is not available for this session.';
          else if (name === 'compress' || name === 'compact') throw new Error('Manual compaction is unavailable in this chat.');
          else if (name === 'new' || name === 'reset') {
            if (arg) throw new Error(`/${name} takes no arguments.`);
            const creation = createSession();
            gen = sessionGenRef.current;
            const created = await creation;
            if (!created || pgen !== profileGenRef.current || created.generation !== sessionGenRef.current) return;
            // createSession restores the saved new-chat draft; never clear it.
            setCommandNotice('New session created.');
            return;
          } else if (name === 'title') {
            const id = stateRef.current.storedSessionId;
            if (!id || !arg) throw new Error('Use /title followed by a title in an open session.');
            await renameSessionInList(id, arg);
            if (!current()) return;
            dispatch({ type: 'session.bound', payload: { liveSessionId: stateRef.current.liveSessionId, storedSessionId: id, title: arg, model: stateRef.current.model } });
            notice = 'Session renamed.';
          } else if (name === 'model') {
            const model = findModelSelection(modelsApiRef.current?.models?.groups, arg, stateRef.current.provider);
            const outcome = await modelsApiRef.current.switchModel(model);
            if (!current() || outcome.status === 'cancelled') return;
            if (outcome.status === 'failed') throw new Error(outcome.message);
            if (outcome.status === 'pending') notice = `${model.id} selected for the new chat.`;
          }
          if (!current()) return;
          setCommandNotice(notice);
          if (draftRevision === draftRevisionRef.current) {
            saveDraft(stateRef.current.storedSessionId || 'new', '');
            setDraft('');
          }
          return;
        }
        await ensureConnected();
        if (!current()) throw new Error('Session changed; message not sent.');
        let liveSessionId = stateRef.current.liveSessionId;
        let storedSessionId = stateRef.current.storedSessionId;
        if (!liveSessionId) {
          const creation = createSession();
          gen = sessionGenRef.current;
          const created = await creation;
          if (!created || pgen !== profileGenRef.current || created.generation !== sessionGenRef.current) throw new Error('Session changed; message not sent.');
          gen = created.generation;
          if (created.modelSwitchBlocked) throw new Error(created.modelSwitchBlocked);
          liveSessionId = created.session_id;
          storedSessionId = created.stored_session_id || created.session_id;
        }
        await settleModelSwitchRef.current?.();
        if (!current()) throw new Error('Session changed; message not sent.');
        if (parsed.kind === 'extension' && !isMenu) {
          // A fresh chat can have a different project catalog after session creation.
          const catalog = await catalogCacheRef.current.load(runtime, liveSessionId);
          if (!current()) return;
          const result = await runExtensionCommand({ commands: runtime.commands, catalog, sessionId: liveSessionId, ...parsed, current });
          if (!current()) return;
          if (result.notice) {
            setCommandNotice(result.notice);
            clearSubmittedDraft(storedSessionId);
            return;
          }
          promptText = result.prompt;
        }
        const images = attachments.filter((file) => String(file.type || '').startsWith('image/'));
        const { extractedBlocks, attachmentErrors } = await prepareAttachments(attachments, {
          attachImage: (image) => {
            if (!current()) throw new Error('Session changed');
            return runtime.prompt.attachImage(liveSessionId, image);
          },
        });
        if (!current()) throw new Error('Session changed; message not sent.');
        if (attachmentErrors.length) throw new Error(`Could not read attachments: ${attachmentErrors.join('; ')}`);
        await submitTurn({
          dispatch: (action) => { if (current()) dispatch(action); },
          id: `user-${Date.now()}-${Math.random().toString(36).slice(2)}`,
          text: parsed.kind === 'extension' ? submittedDraft : parsed.text,
          attachments: attachments.map(({ name, type, size }) => ({ name, type, size })),
          submit: async () => {
            const input = promptText + extractedBlocks.join('') || (images.length ? '(attached image)' : '(attached file)');
            const receipt = await runtime.prompt.submit(liveSessionId, input);
            if (receipt?.status === 'rejected') throw new Error('Hermes rejected this turn.');
          },
        });
        if (!current()) return;
        clearSubmittedDraft(storedSessionId);
        await refreshSessions();
      } catch (error) {
        if (!current()) throw supersededSubmissionError();
        if (current()) {
          setCommandNotice(error?.message || 'Submission failed.');
          if (draftRevision === draftRevisionRef.current) {
            setDraft(String(text || ''));
            saveDraft(stateRef.current.storedSessionId || 'new', String(text || ''));
          }
        }
        throw error;
      } finally {
        sendLockRef.current = false;
      }
    },
    [commandCatalog, createSession, ensureConnected, refreshSessions, runtime, renameSessionInList],
  );

  const stop = useCallback(async () => {
    const liveSessionId = stateRef.current.liveSessionId;
    if (!liveSessionId || runtime.connectionState !== 'open') return;
    await runtime.sessions.interrupt(liveSessionId);
  }, [runtime]);

  // A live-voice delegation: the bubble and the persisted row are what the
  // user said; the recent spoken exchange rides the model input only (the
  // gateway prepends the voice-live turn note, never the system prompt).
  const sendLiveTurn = useCallback(
    async (text, voiceContext = '', options = {}) => {
      const trimmed = String(text || '').trim();
      if (!trimmed) throw new Error('Voice request is empty');
      // Same switch guard as sendMessage: never delegate into the session
      // being left.
      if (switchingRef.current || (options.requireCanonical && sendLockRef.current)) {
        throw new Error('A submission or session switch is already in progress');
      }
      if (options.requireCanonical) sendLockRef.current = true;
      const profileGeneration = profileGenRef.current;
      try {
        let generation = sessionGenRef.current;
        await ensureConnected();
        if (generation !== sessionGenRef.current) throw new Error('Chat session changed');
        let liveSessionId = stateRef.current.liveSessionId;
        let storedSessionId = stateRef.current.storedSessionId;

        if (!liveSessionId) {
          const created = await createSession();
          if (!created) throw new Error('Unable to create chat session');
          if (created.modelSwitchBlocked) throw new Error(created.modelSwitchBlocked);
          generation = created.generation;
          liveSessionId = created.session_id;
          storedSessionId = created.stored_session_id || created.session_id;
        }
        await settleModelSwitchRef.current?.();
        if (generation !== sessionGenRef.current) throw new Error('Chat session changed');
        if (options.isCurrent && !options.isCurrent()) throw new Error('Voice session ended');
        if (options.requireCanonical && stateRef.current.running) {
          throw new Error('Hermes is busy with another request');
        }

        const isCurrent = () => profileGeneration === profileGenRef.current &&
          generation === sessionGenRef.current &&
          (!options.isCurrent || options.isCurrent()) && !switchingRef.current;
        const fetchSnapshot = async (currentCheck) => {
          let timer;
          try {
            return await Promise.race([
              fetchCanonicalRestSnapshot({
                storedSessionId,
                profile,
                fetchMessages: runtime.sessions.getMessages,
                isCurrent: currentCheck,
                maxPages: 8,
                maxRows: 4000,
              }),
              new Promise((resolve) => {
                timer = setTimeout(() => resolve({ complete: false, status: 'timeout' }), 10000);
              }),
            ]);
          } finally {
            clearTimeout(timer);
          }
        };
        const snapshot = options.requireCanonical
          ? await fetchSnapshot(isCurrent)
          : null;
        if (options.requireCanonical && !snapshot?.complete) {
          throw new Error('Could not verify the current chat history');
        }
        if (!isCurrent()) throw new Error('Chat session changed');
        if (options.requireCanonical && stateRef.current.running) {
          throw new Error('Hermes is busy with another request');
        }

        const turnId = globalThis.crypto.randomUUID();
        const messageId = 'voice-' + turnId;
        dispatch({
          type: 'user.message',
          payload: { id: messageId, text: trimmed, attachments: [], turnId },
        });

        try {
          const receipt = await runtime.prompt.submit(liveSessionId, trimmed, {
            surface: 'voice-live',
            voice_context: String(voiceContext || '').slice(0, 6000),
          });
          if (receipt?.status === 'rejected') throw new Error('Hermes rejected this turn.');
        } catch (error) {
          dispatch({ type: 'user.refused', payload: { id: messageId } });
          throw error;
        }
        void refreshSessions().catch(() => undefined);
        const baselineId = snapshot?.messages.at(-1)?.id || 0;
        let observedVoicePrompt = false;
        const readResult = options.requireCanonical ? async () => {
          const current = stateRef.current;
          if (!isCurrent() || (current.liveSessionId && current.liveSessionId !== liveSessionId)) {
            throw new Error('Chat session changed before Hermes finished');
          }
          const ownership = voiceTurnOwnership(current.messages, messageId);
          if (ownership === 'missing' && !observedVoicePrompt) return null;
          if (ownership !== 'current') throw new Error('The voice request was superseded');
          observedVoicePrompt = true;
          const result = await fetchSnapshot(() => isCurrent() &&
            stateRef.current.liveSessionId === liveSessionId &&
            voiceTurnOwnership(stateRef.current.messages, messageId) === 'current');
          if (result.status === 'stale') throw new Error('Chat session changed before Hermes finished');
          if (!result.complete) return null;
          return findCanonicalVoiceReply(result.messages, baselineId, trimmed);
        } : null;
        return { turnId, liveSessionId, readResult };
      } finally {
        if (options.requireCanonical) sendLockRef.current = false;
      }
    },
    [createSession, ensureConnected, refreshSessions, runtime, profile],
  );

  const respondApproval = useCallback(
    async (choice) => {
      const liveSessionId = stateRef.current.liveSessionId;
      if (!liveSessionId) return;
      const approval = stateRef.current.approval;
      if (approval?.srq_id) {
        // Protocol-v7 path: answer the open server→client request frame.
        if (!runtime.answerServerRequest(approval.srq_id, { choice })) {
          dispatch({
            type: 'error',
            payload: { message: 'Gateway disconnected — approval not sent' },
          });
          return;
        }
      } else {
        // Replay fallback: only the queue snapshot exists, no live request.
        await runtime.prompt.respondApproval(liveSessionId, choice);
      }
      dispatch({ type: 'clear.prompt' });
    },
    [runtime],
  );

  const respondClarify = useCallback(
    async (answer, questionId) => {
      const liveSessionId = stateRef.current.liveSessionId;
      const clarify = stateRef.current.clarify;
      const requestId = clarify?.request_id;
      if (!liveSessionId || !requestId) return;

      if (clarify?.srq_id) {
        // Protocol-v7 path: answers ride the request frame; per-question
        // state updates in place until the last answer closes the request
        // with the full map (ClarifyResult.answers).
        if (clarify.batch && Array.isArray(clarify.questions)) {
          const questions = clarify.questions.map((question) =>
            question.qid === String(questionId)
              ? { ...question, answered: true, answer }
              : question,
          );
          dispatch({
            type: 'clarify.answer',
            payload: { questionId, answer },
          });
          if (questions.every((question) => question.answered)) {
            const answers = Object.fromEntries(
              questions.map((question) => [question.qid, question.answer]),
            );
            if (!runtime.answerServerRequest(clarify.srq_id, { answers })) {
              dispatch({
                type: 'error',
                payload: {
                  message: 'Gateway disconnected — clarify answers not sent',
                },
              });
              return undefined;
            }
            dispatch({ type: 'clear.prompt' });
          }
          return { remaining: [] };
        }
        // Single-question shape (not produced by current gateway builds, kept
        // for replay robustness): one answer closes the request.
        if (
          !runtime.answerServerRequest(clarify.srq_id, {
            answers: { [String(questionId || requestId)]: answer },
          })
        ) {
          dispatch({
            type: 'error',
            payload: {
              message: 'Gateway disconnected — clarify answer not sent',
            },
          });
          return undefined;
        }
        dispatch({ type: 'clear.prompt' });
        return { remaining: [] };
      }

      const result = await runtime.prompt.respondClarify(
        liveSessionId,
        requestId,
        answer,
        questionId,
      );

      if (questionId && clarify?.batch) {
        // Per-question lock: mark answered, keep the card until the batch
        // resolves (server reports an empty `remaining`).
        dispatch({
          type: 'clarify.answer',
          payload: { questionId, answer },
        });
        const remaining = result?.remaining;
        const allAnswered = Array.isArray(remaining)
          ? remaining.length === 0
          : (clarify.questions || []).every(
              (question) =>
                question.answered || question.qid === String(questionId),
            );
        if (allAnswered) dispatch({ type: 'clear.prompt' });
      } else {
        dispatch({ type: 'clear.prompt' });
      }
      return result;
    },
    [runtime],
  );

  const respondSecret = useCallback(
    async (kind, value) => {
      const liveSessionId = stateRef.current.liveSessionId;
      const promptState = stateRef.current[kind];
      if (!liveSessionId || !promptState?.request_id) return;
      if (promptState?.srq_id) {
        // Protocol-v7 path: the masked value rides the request frame.
        if (!runtime.answerServerRequest(promptState.srq_id, { value })) {
          dispatch({
            type: 'error',
            payload: { message: 'Gateway disconnected — value not sent' },
          });
          return;
        }
      } else {
        await runtime.prompt.respondSecret(
          liveSessionId,
          kind,
          promptState.request_id,
          value,
        );
      }
      dispatch({ type: 'clear.prompt' });
    },
    [runtime],
  );

  const renameSession = useCallback(
    async (sessionId, title) => {
      await renameSessionInList(sessionId, title);
      if (
        stateRef.current.storedSessionId === sessionId ||
        stateRef.current.liveSessionId === sessionId
      ) {
        dispatch({
          type: 'session.bound',
          payload: {
            liveSessionId: stateRef.current.liveSessionId,
            storedSessionId: stateRef.current.storedSessionId,
            title,
            model: stateRef.current.model,
          },
        });
      }
    },
    [renameSessionInList],
  );

  const removeSession = useCallback(
    async (sessionId) => {
      await removeSessionFromList(sessionId);
      if (
        stateRef.current.storedSessionId === sessionId ||
        stateRef.current.liveSessionId === sessionId
      ) {
        dispatch({ type: 'reset.session' });
        setDraft(loadDraft('new'));
      }
    },
    [removeSessionFromList],
  );

  const updateDraft = useCallback((value) => {
    if (switchingRef.current) return;
    draftRevisionRef.current += 1;
    setDraft(value);
    saveDraft(stateRef.current.storedSessionId || 'new', value);
  }, []);

  // A busy acknowledgement belongs to the captured view, not to the turn that
  // happened to be running when it was submitted. A later edit is separate.
  const submitBusyMessage = useCallback((action, text, context) => {
    const currentState = stateRef.current;
    const liveId = currentState.liveSessionId;
    const storedId = currentState.storedSessionId;
    const originDraftKey = storedId || 'new';
    const originDraft = draft;
    const draftRevision = draftRevisionRef.current;
    const profileGen = profileGenRef.current;
    const sessionGen = sessionGenRef.current;
    const stamp = { runtime, profile, profileGen, sessionGen, liveId };
    const owned = () => profileGenRef.current === profileGen &&
      sessionGenRef.current === sessionGen && busyViewRef.current.runtime === runtime &&
      busyViewRef.current.profile === profile && !switchingRef.current &&
      stateRef.current.liveSessionId === liveId;
    return runBusyInput({ action, state: currentState, context, text,
      switching: switchingRef.current, modelSwitching: modelsApiRef.current?.switching !== false,
      runtime, profile, profileGen, sessionGen, draftRevision, originDraft, storedId,
      lock: sendLockRef, scope: busyCanonicalScopeRef, owned,
      consume: () => {
        if (text !== originDraft) return;
        const consumed = consumeOriginDraft({ key: originDraftKey, snapshot: originDraft,
          revision: draftRevision, currentRevision: draftRevisionRef.current,
          current: owned(), load: loadDraftStrict, save: clearDraftStrict });
        if (consumed) setDraft('');
      },
      notice: setCommandNotice,
      setSubmitting: (active) => {
        if (active) setBusyPending(stamp);
        else setBusyPending((pending) => releaseBusyPending(pending, stamp));
      },
    }).finally(() => {
      if (owned() && canonicalAliveRef.current) setCanonicalRefreshSignal((value) => value + 1);
    });
  }, [draft, profile, runtime, setBusyPending, setCanonicalRefreshSignal]);
  const queueMessage = useCallback((text, context) => submitBusyMessage('queue', text, context), [submitBusyMessage]);
  const steerMessage = useCallback((text, context) => submitBusyMessage('steer', text, context), [submitBusyMessage]);
  const busySubmitting = busyPendingForView(busyPending, { runtime, profile,
    profileGen: profileGenRef.current, sessionGen: sessionGenRef.current,
    liveId: state.liveSessionId, switching: switchingRef.current });

  // Profile switch is a generation boundary: bump the generation, clear the
  // active session + pending model synchronously (before the swapped runtime's
  // events can land), then let the connection effect reconnect and reopen the
  // new profile's most recent session.
  const selectProfile = useCallback(
    (name) => {
      const next = name || '';
      if (next === profileName) return;
      profileGenRef.current += 1;
      sessionTransitions.resetForProfile();
      setCommandNotice('');
      dispatch({ type: 'reset.session', payload: { profile: next } });
      setPendingModel(null);
      setDraft(loadDraft('new'));
      setProfileName(next);
      savePanelState({ ...loadPanelState(), hermesProfile: next });
    },
    [profileName, sessionTransitions, setPendingModel, setProfileName],
  );

  const profilesApi = useHermesProfiles({
    runtime,
    ready: state.connectionState === 'open',
  });

  const getModelSwitchGeneration = useCallback(() => sessionGenRef.current, []);
  const applyModelSelection = useCallback((sessionId, model, provider) => {
    dispatch({ type: 'model.applied', payload: { sessionId, model, provider } });
  }, []);
  const modelsApi = useHermesModels({
    runtime,
    currentModel: state.model,
    currentProvider: state.provider,
    sessionId: state.liveSessionId,
    ready: state.connectionState === 'open',
    generation: sessionGenRef.current,
    getGeneration: getModelSwitchGeneration,
    pendingModel,
    setPendingModel,
    onApplied: applyModelSelection,
  });

  modelsApiRef.current = modelsApi;

  useEffect(() => {
    defaultModelRef.current = modelsApi.defaultModel;
  }, [modelsApi.defaultModel]);

  useEffect(() => {
    settleModelSwitchRef.current = modelsApi.settlePendingSwitch;
  }, [modelsApi.settlePendingSwitch]);

  useEffect(() => {
    modelsLoadingRef.current = modelsApi.loading;
  }, [modelsApi.loading]);

  // Derive eligibility from this render, not the effect-synchronized refs.
  const canonicalEligible = useMemo(() => {
    if (!busyCanonicalScopeRef.current || state.running) return false;
    return canonicalRefreshEligible({ runtime, profile, profileGen: profileGenRef.current,
      sessionGen: sessionGenRef.current, liveSessionId: state.liveSessionId,
      storedSessionId: state.storedSessionId, switching: switchingRef.current,
      blocked: sendLockRef.current || busySubmitting || modelsApi.switching !== false, state });
  }, [runtime, profile, state, busySubmitting, modelsApi.switching]);

  useEffect(() => {
    canonicalRefreshDriverRef.current.signal();
  }, [canonicalRefreshSignal, canonicalEligible, runtime, profile, state.liveSessionId,
    state.storedSessionId, busyPending, modelsApi.switching]);

  useEffect(() => {
    const pending = pendingCanonicalCommitRef.current;
    const view = getCanonicalView();
    if (!pending || pending.started || !canonicalCommitMatches(pending, state.canonicalRefreshReceipt, view, busyCanonicalScopeRef.current)) return;
    pending.started = true;
    const epoch = canonicalEpochRef.current;
    const stillCurrent = () => canonicalAliveRef.current && canonicalEpochRef.current === epoch &&
      pendingCanonicalCommitRef.current === pending &&
      canonicalCommitMatches(pending, stateRef.current.canonicalRefreshReceipt, getCanonicalView(), busyCanonicalScopeRef.current);
    writeTranscript(cacheStore(), pending.scope.storedSessionId, {
      messages: pending.snapshot.messages, title: view.state.title,
    }, { profile: pending.scope.profile }).then(() => {
      if (!stillCurrent()) return;
      if (!pending.marker.trackLaterTurns) busyCanonicalScopeRef.current = null;
      pendingCanonicalCommitRef.current = null;
    }).catch(() => {
      if (stillCurrent()) setCommandNotice('Reopen the chat and check its history before sending again.');
    });
  }, [state.canonicalRefreshReceipt, canonicalEligible, getCanonicalView, cacheStore]);

  return {
    state,
    nativeActivity,
    sessionSwitching: switchOwner !== null,
    commandNotice,
    commandCatalog,
    sessions: sessionsApi.sessions,
    sessionsLoading: sessionsApi.sessionsLoading,
    sessionsError: sessionsApi.sessionsError,
    pinnedIds: sessionsApi.pinnedIds,
    togglePin: sessionsApi.togglePin,
    searching: sessionsApi.searching,
    bootstrapError: connectionBootstrapError,
    draft,
    query: sessionsApi.query,
    setQuery: sessionsApi.setQuery,
    updateDraft,
    refreshSessions: sessionsApi.refreshSessions,
    createSession,
    resumeSession,
    sendMessage,
    queueMessage,
    steerMessage,
    busySubmitting,
    sendLiveTurn,
    stop,
    respondApproval,
    respondClarify,
    respondSecret,
    renameSession,
    removeSession,
    runtime,
    profile,
    profiles: profilesApi.profiles,
    profilesLoading: profilesApi.loading,
    selectProfile,
    pendingModel,
    models: modelsApi.models,
    currentModel: modelsApi.currentModel,
    currentTier: modelsApi.currentTier,
    currentProvider: modelsApi.currentProvider,
    modelConfirmation: modelsApi.confirmation,
    respondToModelSwitch: modelsApi.respondToSwitch,
    modelNotice: modelsApi.notice,
    modelQueued: modelsApi.queued,
    defaultModel: modelsApi.defaultModel,
    modelsLoading: modelsApi.loading,
    modelSwitching: modelsApi.switching,
    switchModel: modelsApi.switchModel,
  };
}
