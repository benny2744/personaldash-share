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
import { chatReducer, createInitialChatState, normalizeHistoryMessages, toolsFromNormalizedHistory } from '@/lib/hermes/chatReducer';
import { sessionReadinessReducer } from '@/lib/hermes/sessionReadiness';
import { runExtensionCommand } from '@/lib/hermes/extensionCommands';
import { parseChatInput, selectRunStatus } from '@/lib/hermes/commandStatus';
import { createCommandCatalogCache } from '@/lib/hermes/commandCatalogCache';
import { finishAcknowledgedTurn, isSubmissionEvidence, submitTurn } from '@/lib/hermes/submitTurn';
import { busyPendingForView, releaseBusyPending, runBusyInput } from '@/lib/hermes/busyInput';
import { createDraftMemory, submissionIsCurrent, supersededSubmissionError } from '@/lib/hermes/submissionOwnership';
import { isPastedImage, prepareAttachments } from '@/lib/hermes/attachments';
import { flushCompletedTranscript, reconcileTranscript } from '@/lib/hermes/transcriptSync';
import { canonicalCommitMatches, canonicalRefreshEligible, createIdleCanonicalRefresh } from '@/lib/hermes/idleCanonicalRefresh';
import { canonicalScopeMatches, fetchCanonicalRestSnapshot, findCanonicalVoiceReply, voiceTurnOwnership } from '@/lib/hermes/canonicalRefresh';
import { fetchPreviewExchange, projectPreviewExchange } from '@/lib/hermes/transcriptPrefetch';
import { createSessionTransitions } from '@/lib/hermes/sessionTransitions';
import { resolveResumeTarget } from '@/lib/hermes/resumeTarget';
import {
  createSessionWithModel,
  findModelSelection,
} from '@/lib/hermes/modelSwitch';
import {
  loadDraft,
  loadPanelState,
  saveDraft,
  savePanelState,
} from '@/lib/hermes/panelState';
import { getLocalStore } from '@/lib/cache/localStore';
import { deleteTranscript, readTranscript, writeTranscript } from '@/lib/cache/hermesCache';
import { markSync } from '@/lib/cache/diagnostics';
import { useHermesConnection } from './useHermesConnection';
import { useHermesSessions, profileAuthorizationEpoch, profileAuthorizationDenied, clearProfileAuthorizationDenial, denyProfileAuthorization, subscribeAuthorizationDenial } from './useHermesSessions';
import { useHermesProfiles } from './useHermesProfiles';
import { useHermesModels } from './useHermesModels';
import { useNativeActivity } from './useNativeActivity';

const exactIdentity = value => typeof value === 'string' && value.length > 0 && value === value.trim();
const previewKey = (profile, id) => JSON.stringify([profile, id]);

function destinationTitle(row, owner, profile) {
  if (!row || (row.session_id || row.id) !== owner ||
      (row.session_id != null && row.session_id !== owner) || (row.id != null && row.id !== owner)) return '';
  const profiles = ['profile', 'profile_name'].filter(key => Object.hasOwn(row, key)).map(key => row[key]);
  if (profiles.some(name => !exactIdentity(name) || (profile && name !== profile) || name !== profiles[0])) return '';
  return exactIdentity(row.title) ? row.title : '';
}

function resumeOwner(result, target, profile, knownOwner, priorOwner) {
  const parts = [result, result?.info];
  const profiles = parts.flatMap(part => part ? ['profile', 'profile_name'].filter(key => Object.hasOwn(part, key)).map(key => part[key]) : []);
  if (profiles.some(name => !exactIdentity(name) || (profile && name !== profile) || name !== profiles[0])) return null;
  const explicit = parts.flatMap(part => part && Object.hasOwn(part, 'stored_session_id') ? [part.stored_session_id] : []);
  if (explicit.length) {
    if (!exactIdentity(result?.session_id) || explicit.some(id => !exactIdentity(id) || id !== explicit[0])) return null;
    return explicit[0];
  }
  if (!exactIdentity(result?.session_id) || !exactIdentity(result?.session_key) || !exactIdentity(result?.resumed) ||
      result.session_key !== target || result.resumed !== target ||
      (knownOwner && knownOwner !== target) || (priorOwner && priorOwner !== target) ||
      profiles.some(name => !exactIdentity(name) || (profile && name !== profile) || name !== profiles[0])) return null;
  return target;
}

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
  const submissionEvidenceRef = useRef(null);
  const pendingRebindRef = useRef(null);
  const transportGenerationRef = useRef(0);
  const eventSequenceRef = useRef(0);
  const hydrationRef = useRef(null);
  const [transcriptPreview, setTranscriptPreview] = useState(null);
  const [selectedSessionId, setSelectedSessionId] = useState(null);
  const [latestPreview, setLatestPreview] = useState(null);
  const [readingToken, setReadingToken] = useState(null);
  const readingTokenRef = useRef(null);
  const invalidateReading = useCallback(() => { readingTokenRef.current = null; setReadingToken(null); }, []);
  const rebindRequiredRef = useRef(false);
  const [rebindRequired, setRebindRequired] = useState(false);
  const previewRequestRef = useRef(null);
  const previewScopeRef = useRef(null);
  const previewMemoryRef = useRef(new Map());
  const verifiedRostersRef = useRef(new Map());
  const verifiedProfilesRef = useRef(new Map());
  const reconnectOriginRef = useRef(null);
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
  useEffect(() => () => {
    previewRequestRef.current?.abort();
    readingTokenRef.current = null;
  }, [runtime]);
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
  const [attachmentOwner, setAttachmentOwner] = useState(0);
  const attachmentOwnerRef = useRef(0);
  const invalidateAttachmentOwner = useCallback(() => {
    attachmentOwnerRef.current += 1;
    setAttachmentOwner(attachmentOwnerRef.current);
  }, []);
  // True while a session switch (resume/create) is in flight: sendMessage and
  // sendLiveTurn refuse to run, and the composer is disabled, so a typed
  // message can never land in the session being left.
  const switchingRef = useRef(false);
  const manualIntentRef = useRef({ generation: 0, pending: false });
  const profileTargetRef = useRef(null);
  const [profileTargetVersion, setProfileTargetVersion] = useState(0);
  const pendingSelectionRef = useRef([]);
  const [selectionRetry, setSelectionRetry] = useState(null);
  const unverifiedOwnerRef = useRef(false);
  const [unverifiedOwner, setUnverifiedOwner] = useState(false);
  const [draftReasoning, setDraftReasoning] = useState('');
  const draftReasoningRef = useRef('');
  const reasoningLockRef = useRef(false);
  const [reasoningOperation, setReasoningOperation] = useState(null);
  const [reasoningError, setReasoningError] = useState(null);
  const [switchOwner, dispatchReadiness] = useReducer(sessionReadinessReducer, null);
  // Stable settle handle for sends: resolves when an in-flight model switch
  // finishes, so a submitted turn always runs on the picked model. Declared
  // with the other refs; synced from modelsApi via effect below.
  const settleModelSwitchRef = useRef(null);
  // Generation boundary for profile switches: every async continuation
  // captures the current profile generation and abandons work if it changed.
  const profileGenRef = useRef(0);
  // Memory remains authoritative across navigation and storage failures.
  const draftMemoryRef = useRef(null);
  if (!draftMemoryRef.current) draftMemoryRef.current = createDraftMemory({
    load: (key, owner) => loadDraft(owner ? `profile:${encodeURIComponent(owner)}:${key}` : key),
    save: (key, value, owner) => saveDraft(owner ? `profile:${encodeURIComponent(owner)}:${key}` : key, value),
  });
  const readViewDraft = (key) => draftMemoryRef.current.read(busyViewRef.current.profile, key);
  const writeViewDraft = (key, value) => draftMemoryRef.current.write(busyViewRef.current.profile, key, value);
  const [sessionTransitions] = useState(() => createSessionTransitions({
    sessionGenRef, switchingRef, dispatch, dispatchReadiness,
    getState: () => stateRef.current,
    restoreDraft: (key) => setDraft(readViewDraft(key)),
    onUnsafeRestore: () => {
      invalidateAttachmentOwner();
      unverifiedOwnerRef.current = true;
      setUnverifiedOwner(true);
      setDraft('');
    },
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
      blocked: profileAuthorizationDenied(busyViewRef.current.profile) || !canonicalAliveRef.current || sendLockRef.current || modelsApiRef.current?.switching !== false,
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
      onAuthorizationFailure: denyProfileAuthorization,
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
    return [current.liveSessionId, current.storedSessionId, ...pendingSelectionRef.current];
  }, []);

  const profilesApi = useHermesProfiles({ runtime, ready: state.connectionState === 'open' });
  const rosterRowsRef = useRef(new Map());
  const deletionGenerationsRef = useRef(new Map());
  const deletionScopeRef = useRef(null);
  const getDeletionGeneration = useCallback(owner => deletionGenerationsRef.current.get(owner) || 0, []);

  const invalidateProfileSession = useCallback((owner, id) => {
    previewMemoryRef.current.delete(previewKey(owner, id));
    verifiedRostersRef.current.get(owner)?.delete(id);
  }, []);

  const onSessionDeleted = useCallback((owner, id) => {
    deletionGenerationsRef.current.set(owner, getDeletionGeneration(owner) + 1);
    invalidateProfileSession(owner, id);
    const rows = rosterRowsRef.current.get(owner);
    if (rows) rosterRowsRef.current.set(owner, rows.filter(row => row?.id !== id && row?.session_id !== id));
    draftMemoryRef.current.write(owner, id, '');
    Promise.resolve().then(() => deleteTranscript(cacheStore(), id, owner)).catch(() => {});
    const target = profileTargetRef.current;
    if (target?.profile === owner && target.storedId === id) {
      profileTargetRef.current = null;
      manualIntentRef.current.generation += 1;
      manualIntentRef.current.pending = false;
    }
    if (busyViewRef.current.profile !== owner) return;
    sessionTransitions.invalidateSnapshot(id);
    const current = stateRef.current;
    const origin = reconnectOriginRef.current;
    const matches = value => value?.storedSessionId === id || value?.liveSessionId === id;
    if (deletionScopeRef.current?.profile === owner) deletionScopeRef.current.ids.add(id);
    if (switchingRef.current && matches(origin) && !pendingSelectionRef.current.includes(id) && !matches(current)) {
      reconnectOriginRef.current = null;
      invalidateAttachmentOwner();
      return;
    }
    if (!matches(current) && !(switchingRef.current && pendingSelectionRef.current.includes(id))) return;
    reconnectOriginRef.current = null;
    pendingSelectionRef.current = [];
    previewRequestRef.current?.abort();
    setTranscriptPreview(null);
    setLatestPreview(null);
    setSelectedSessionId(null);
    setSelectionRetry(null);
    invalidateReading();
    invalidateAttachmentOwner();
    hydrationRef.current = null;
    rebindRequiredRef.current = false;
    setRebindRequired(false);
    sessionTransitions.resetForProfile();
    dispatch({ type: 'reset.session' });
    setDraft(draftMemoryRef.current.read(owner, 'new'));
  }, [cacheStore, getDeletionGeneration, invalidateAttachmentOwner, invalidateProfileSession, invalidateReading, sessionTransitions, setSelectionRetry]);

  const canPrefetch = useCallback(() => stateRef.current.connectionState === 'open', []);
  const rememberPreview = useCallback((id, messages, title, ownerRuntime, ownerProfile, servingProfile) => {
    if (busyViewRef.current.runtime !== ownerRuntime || busyViewRef.current.profile !== ownerProfile ||
        !verifiedProfilesRef.current.has(ownerProfile) ||
        (servingProfile && servingProfile !== verifiedProfilesRef.current.get(ownerProfile)) ||
        !verifiedRostersRef.current.get(ownerProfile)?.has(id)) return;
    const snapshot = normalizeHistoryMessages(messages).filter(row => (row.role === 'user' || row.role === 'assistant') &&
      typeof row.content === 'string' && !row.provisional).slice(-50)
      .map(({ id: rowId, role, content }) => ({ id: rowId, role, content: content.replace(/data:[^\s)]+/gi, '[media]').slice(0, 20000) }));
    while (snapshot.length && new TextEncoder().encode(JSON.stringify(snapshot)).length > 262144) snapshot.shift();
    if (!snapshot.length) return;
    const key = previewKey(ownerProfile, id);
    previewMemoryRef.current.delete(key);
    previewMemoryRef.current.set(key, { messages: snapshot, title, runtime: ownerRuntime, profile: ownerProfile, owner: id, at: Date.now() });
    if (previewMemoryRef.current.size > 8) previewMemoryRef.current.delete(previewMemoryRef.current.keys().next().value);
  }, []);
  const onAuthenticatedRoster = useCallback((ownerProfile, rows) => {
    rosterRowsRef.current.set(ownerProfile, rows);
    const ids = new Set(rows.filter(row => row && exactIdentity(row.session_id || row.id) &&
      (!row.session_id || !row.id || row.session_id === row.id) &&
      ['profile', 'profile_name'].every(key => !Object.hasOwn(row, key) || row[key] === ownerProfile || (verifiedProfilesRef.current.has(ownerProfile) && row[key] === verifiedProfilesRef.current.get(ownerProfile))))
      .map(row => row.session_id || row.id));
    verifiedRostersRef.current.set(ownerProfile, ids);
    for (const [key, entry] of previewMemoryRef.current) {
      if (entry.profile === ownerProfile && !ids.has(entry.owner)) previewMemoryRef.current.delete(key);
    }
  }, []);

  useEffect(() => {
    verifiedProfilesRef.current = profilesApi.error ? new Map() : new Map(profilesApi.profiles.filter(row => typeof row.name === 'string' && row.name.trim()).map(row => [row.isDefault ? '' : row.name, row.name]));
    for (const [owner, rows] of rosterRowsRef.current) onAuthenticatedRoster(owner, rows);
  }, [profilesApi.profiles, profilesApi.error, onAuthenticatedRoster]);

  useEffect(() => subscribeAuthorizationDenial((deniedProfile) => {
    for (const [key, entry] of previewMemoryRef.current) {
      if (entry.profile === deniedProfile) previewMemoryRef.current.delete(key);
    }
    for (const key of verifiedRostersRef.current.keys()) {
      if (key === deniedProfile) verifiedRostersRef.current.delete(key);
    }
    for (const key of rosterRowsRef.current.keys()) {
      if (key === deniedProfile) rosterRowsRef.current.delete(key);
    }
    if (busyViewRef.current.profile !== deniedProfile) return;
    canonicalEpochRef.current += 1;
    pendingCanonicalCommitRef.current = null;
    busyCanonicalScopeRef.current = null;
    previewRequestRef.current?.abort();
    invalidateReading();
    setLatestPreview(null);
    setTranscriptPreview(null);
    setSelectedSessionId(null);
    if (pendingSelectionRef.current[0]) setSelectionRetry(pendingSelectionRef.current[0]);
    invalidateAttachmentOwner();
    unverifiedOwnerRef.current = true;
    setUnverifiedOwner(true);
    setDraft('');
    dispatch({ type: 'reset.session' });
  }), [invalidateReading, invalidateAttachmentOwner]);

  const sessionsApi = useHermesSessions({
    runtime,
    cacheStore,
    profile,
    getActiveSessionIds,
    canPrefetch,
    onPrefetchSnapshot: rememberPreview,
    onAuthenticatedRoster,
    onSessionDeleted,
    getDeletionGeneration,
  });
  const waitForPrefetchWrite = sessionsApi.waitForPrefetchWrite;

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
    if (busyViewRef.current.runtime !== runtime) return;
    catalogCacheRef.current.invalidate(runtime);
    if (connectionState === 'closed' || connectionState === 'error') {
      if (stateRef.current.storedSessionId || (stateRef.current.switching && reconnectOriginRef.current?.storedSessionId)) {
        rebindRequiredRef.current = true;
        setRebindRequired(true);
      }
      setTranscriptPreview(null);
      previewRequestRef.current?.abort();
      setLatestPreview(null);
      invalidateReading();
      transportGenerationRef.current += 1;
      hydrationRef.current = null;
    }
    if (connectionState === 'open') {
      setCatalogRevision((revision) => revision + 1);
      if (busyViewRef.current.runtime === runtime) setCanonicalRefreshSignal((value) => value + 1);
    }
    dispatch({ type: 'connection', payload: connectionState });
  }, [runtime, setCatalogRevision, setCanonicalRefreshSignal, invalidateReading]);

  const handleGatewayEvent = useCallback(
    (event) => {
      if (busyViewRef.current.runtime !== runtime || busyViewRef.current.profile !== profile) return;
      const scope = previewScopeRef.current;
      if (scope && (/^(message|tool|session|subagent|thinking|reasoning|approval|clarify|sudo|secret)\./.test(event?.type || '') || event?.type === 'error')) {
        if (!event.session_id || event.session_id !== scope.priorLiveId || event.session_id === scope.owner) {
          scope.invalid = true;
          if (event.session_id && event.session_id === scope.owner) setTranscriptPreview(null);
          setLatestPreview(null);
          invalidateReading();
        }
      }
      // GatewayClient forwards frame.params unchanged; session-mutating events
      // without a top-level session_id cannot be attributed to this binding.
      if (!event?.session_id && (/^(message|tool|session|subagent|thinking|reasoning)\./.test(event?.type || '') || event?.type === 'error')) return;
      const pendingHydration = hydrationRef.current;
      if (pendingHydration && !pendingHydration.bound && pendingHydration.runtime === runtime &&
          pendingHydration.profile === profile && pendingHydration.transport === transportGenerationRef.current &&
          pendingHydration.generation === sessionGenRef.current && event?.session_id &&
          (/^(message|tool|session|subagent|thinking|reasoning|approval|clarify|sudo|secret)\./.test(event.type || '') || event.type === 'error')) {
        if (event.session_id !== pendingHydration.priorLiveId || event.session_id === pendingHydration.requestedId) {
          setLatestPreview(null);
          pendingHydration.previewInvalid = true;
        }
        pendingHydration.count = Math.min(pendingHydration.count + 1, 129);
        if (pendingHydration.events.length < 128) pendingHydration.events.push(event);
        else if (event.type === 'message.complete' || event.type === 'tool.start' || event.type === 'tool.complete' || event.type === 'error' ||
                 (event.type === 'session.info' && event.payload?.running === false)) {
          let replace = pendingHydration.events.findIndex(item => !['message.complete', 'tool.start', 'tool.complete', 'error'].includes(item.type) &&
            !(item.type === 'session.info' && item.payload?.running === false));
          if (replace < 0) replace = pendingHydration.events.findIndex(item => item.type === 'tool.start');
          if (replace < 0) replace = pendingHydration.events.findIndex(item => item.type !== 'message.complete' && item.type !== 'error' && !(item.type === 'session.info' && item.payload?.running === false));
          if (replace < 0 && (event.type === 'message.complete' || event.type === 'error')) replace = 0;
          if (replace >= 0) {
            pendingHydration.events.splice(replace, 1);
            pendingHydration.events.push(event);
          }
        }
        return;
      }
      if (event?.session_id && !stateRef.current.liveSessionId && !stateRef.current.switchingFromSessionId) return;
      if (event?.session_id && stateRef.current.liveSessionId && event.session_id !== stateRef.current.liveSessionId) return;
      const sequence = ++eventSequenceRef.current;
      if (!switchingRef.current || pendingSelectionRef.current.includes(event?.session_id)) setLatestPreview(null);
      const hydration = hydrationRef.current;
      if (hydration && hydration.runtime === runtime && hydration.profile === profile &&
          hydration.transport === transportGenerationRef.current && hydration.generation === sessionGenRef.current &&
          event?.session_id && (!hydration.liveId || event.session_id === hydration.liveId) &&
          (/^(message|tool|session|subagent|thinking|reasoning|approval|clarify|sudo|secret)\./.test(event.type || '') || event.type === 'error')) {
        setTranscriptPreview(null);
        hydration.previewInvalid = true;
        hydration.lastSequence = sequence;
        hydration.count = Math.min(hydration.count + 1, 129);
      }
      modelsApiRef.current?.handleModelEvent(event);
      if (event?.type === 'skills.changed' || event?.type === 'commands.catalog.changed' || event?.type === 'catalog.changed') {
        catalogCacheRef.current.invalidate(runtime);
        setCatalogRevision((revision) => revision + 1);
      }
      if (event?.type === 'message.complete' && event.session_id &&
          event.session_id === stateRef.current.liveSessionId &&
          busyViewRef.current.runtime === runtime && busyViewRef.current.profile === profile) {
        previewMemoryRef.current.delete(previewKey(profile, stateRef.current.storedSessionId));
        setCanonicalRefreshSignal((value) => value + 1);
        const marker = busyCanonicalScopeRef.current;
        const sameOwner = marker && marker.runtime === runtime && marker.profile === profile &&
          marker.profileGen === profileGenRef.current && marker.sessionGen === sessionGenRef.current &&
          marker.liveId === event.session_id && (marker.storedId === null || marker.storedId === stateRef.current.storedSessionId);
        if (!sameOwner && !profileAuthorizationDenied(profile) && !unverifiedOwnerRef.current && stateRef.current.storedSessionId) {
          busyCanonicalScopeRef.current = { runtime, profile, profileGen: profileGenRef.current,
            sessionGen: sessionGenRef.current, liveId: event.session_id, storedId: stateRef.current.storedSessionId,
            trackLaterTurns: false };
        }
      }
      const submission = submissionEvidenceRef.current;
      if (submission && submission.runtime === runtime && busyViewRef.current.runtime === runtime &&
          submission.current() && (!event?.session_id || submission.sessionId === event.session_id) &&
          isSubmissionEvidence(event, submission)) submission.observed = true;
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
          const view = getCanonicalView();
          flushCompletedTranscript(scope, view, cacheStore).then(() => {
            if (canonicalScopeMatches(scope, getCanonicalView()) && canonicalRefreshEligible(view) &&
                view.state.canonicalRefreshReceipt?.mode !== 'cache-only' && view.state.messages.length &&
                view.state.messages.every(row => !row.provisional && Number.isSafeInteger(row.id) && row.id > 0)) {
              rememberPreview(scope.storedSessionId, view.state.messages, view.state.title, runtime, profile);
            }
          }).catch(() => {
            // The transcript cache is best effort. Reopening fetches saved history.
          });
        }, 2000);
      }
    },
    [cacheStore, getCanonicalView, profile, runtime, setCatalogRevision, setCanonicalRefreshSignal, invalidateReading, rememberPreview],
  );

  const getSessionSnapshot = useCallback(
    () => ({
      storedSessionId: stateRef.current.storedSessionId || (stateRef.current.switching ? reconnectOriginRef.current?.storedSessionId : null),
      running: stateRef.current.running,
      manualGeneration: manualIntentRef.current.generation,
      manualPending: manualIntentRef.current.pending,
      rebindRequired: rebindRequiredRef.current,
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
    onInitialConnecting: sessionsApi.startInitialList,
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

  const createSession = useCallback(async ({ preserveAttachmentOwner = false } = {}) => {
    if (profileAuthorizationDenied(profile)) {
      setCommandNotice('Reopen a chat and verify its history before starting a new chat.');
      return null;
    }
    const intent = ++manualIntentRef.current.generation;
    manualIntentRef.current.pending = true;
    setSelectionRetry(null);
    invalidateReading();
    previewRequestRef.current?.abort();
    setLatestPreview(null);
    setSelectedSessionId(null);
    hydrationRef.current = null;
    const fromNew = !unverifiedOwnerRef.current && !stateRef.current.storedSessionId && !stateRef.current.switching;
    const transition = sessionTransitions.begin();
    const draftRevision = draftRevisionRef.current;
    let createdOnTransport = false;
    try {
      await ensureConnected();
      if (!transition.isCurrent()) return null;
      // Only an explicit picker choice overrides the Hermes profile default.
      const pending = pendingModelRef.current;
      const pendingReasoning = draftReasoningRef.current;
      // A failed create RPC does not prove that the gateway kept its prior binding.
      createdOnTransport = true;
      const created = await createSessionWithModel(runtime.sessions, pending, transition.isCurrent, pendingReasoning);
      if (!created || !transition.isCurrent()) return null;
      const { result, createdWithOverride, desiredProvider } = created;
      const liveId = result?.session_id;
      const topOwner = result?.stored_session_id;
      const nestedOwner = result?.info?.stored_session_id;
      if (typeof liveId !== 'string' || !liveId.trim() ||
          !(typeof (topOwner || nestedOwner) === 'string' && (topOwner || nestedOwner).trim()) ||
          (topOwner && nestedOwner && topOwner !== nestedOwner)) {
        throw new Error('Session identity could not be verified.');
      }
      const owner = topOwner || nestedOwner;
      if (!preserveAttachmentOwner) invalidateAttachmentOwner();
      unverifiedOwnerRef.current = false;
      setUnverifiedOwner(false);
      rebindRequiredRef.current = false;
      setRebindRequired(false);
      transition.bind({
        liveSessionId: liveId,
        storedSessionId: owner,
        title: result.info?.title || 'New chat',
        model: result.info?.model,
        provider: result.info?.provider,
        reasoningEffort: result.info?.reasoning_effort,
        reasoningWire: result.info?.reasoning_effort_wire,
      });
      if (manualIntentRef.current.generation === intent) manualIntentRef.current.pending = false;
      draftReasoningRef.current = '';
      setDraftReasoning('');
      // Some provider/model pairs only resolve in the switch RPC.
      // Use the same confirmation flow and keep any unsent draft if refused.
      let modelSwitchBlocked = null;
      if (pending?.id && (result.info?.model !== pending.id ||
          (!createdWithOverride && desiredProvider && result.info?.provider !== desiredProvider))) {
        const switched = await modelsApiRef.current.switchModel(
          { ...pending, provider: desiredProvider },
          { sessionId: result.session_id, reasoningEffort: pendingReasoning },
        );
        if (switched.status === 'failed' || switched.status === 'cancelled') {
          modelSwitchBlocked = switched.message || 'Model switch cancelled. Your message is still in the draft.';
        }
      }
      if (!transition.isCurrent()) return null;
      dispatch({ type: 'history.loaded', payload: { messages: [], fresh: true } });
      if (draftRevision === draftRevisionRef.current) {
        const newDraft = fromNew ? readViewDraft('new') : '';
        if (fromNew && !preserveAttachmentOwner) {
          writeViewDraft(owner, newDraft);
          writeViewDraft('new', '');
        }
        setDraft(newDraft);
      }
      if (pendingModelRef.current?.id) setPendingModel(null);
      // Sidebar cache failures must not undo a successfully created binding.
      try { await refreshSessions(); } catch { /* sidebar can refresh later */ }
      if (!transition.isCurrent()) return null;
      return { ...result, stored_session_id: owner, generation: transition.generation, modelSwitchBlocked };
    } catch (error) {
      transition.restore(`Could not create session — ${error?.message || error}`, { unsafe: createdOnTransport || unverifiedOwnerRef.current });
      throw error;
    } finally {
      if (manualIntentRef.current.generation === intent) manualIntentRef.current.pending = false;
      transition.finish();
    }
  }, [
    sessionTransitions,
    profile,
    invalidateReading,
    invalidateAttachmentOwner,
    ensureConnected,
    refreshSessions,
    runtime,
    setPendingModel,
    setDraftReasoning,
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
          snapshot: true,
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
      setTranscriptPreview(null);
      const hydration = hydrationRef.current;
      if (hydration?.bound && hydration.liveId === params.session_id) hydration.previewInvalid = true;
      if (hydration?.bound && hydration.liveId === params.session_id && hydration.generation === sessionGenRef.current) {
        hydration.lastSequence = ++eventSequenceRef.current;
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
      const intent = reconnect ? null : ++manualIntentRef.current.generation;
      if (!reconnect) {
        manualIntentRef.current.pending = true;
        setSelectionRetry(null);
      }
      pendingSelectionRef.current = [sessionId];
      const deletionScope = { profile, ids: new Set() };
      deletionScopeRef.current = deletionScope;
      const authorizationEpoch = profileAuthorizationEpoch(profile);
      const deniedAtStart = profileAuthorizationDenied(profile);
      const view = stateRef.current;
      const prior = reconnect && view.switching && reconnectOriginRef.current
        ? reconnectOriginRef.current : view;
      if (!view.switching) reconnectOriginRef.current = view;
      setTranscriptPreview(null);
      setLatestPreview(null);
      invalidateReading();
      previewRequestRef.current?.abort();
      const transition = sessionTransitions.begin({ reconnect });
      setSelectedSessionId(reconnect ? null : sessionId);
      if (!reconnect) {
        setDraft('');
        setDraftReasoning('');
      }
      const controller = new AbortController();
      previewRequestRef.current = controller;
      const previewScope = { owner: sessionId, priorLiveId: prior.liveSessionId, invalid: false };
      previewScopeRef.current = previewScope;
      const previewTransport = transportGenerationRef.current;
      let previewFinished = false;
      let previewDenied = false;
      let freshPreview = null;
      const token = { runtime, profile, generation: transition.generation, transport: previewTransport, owner: sessionId };
      const previewCurrent = () => profileAuthorizationEpoch(profile) === authorizationEpoch && !previewFinished && !controller.signal.aborted && transition.isCurrent() &&
        busyViewRef.current.runtime === runtime && busyViewRef.current.profile === profile &&
        transportGenerationRef.current === previewTransport && !previewScope.invalid && !hydrationRef.current?.previewInvalid;
      const entry = !deniedAtStart && !reconnect && !afterDisconnect && !unverifiedOwnerRef.current &&
        verifiedProfilesRef.current.has(profile) && verifiedRostersRef.current.get(profile)?.has(sessionId) &&
        previewMemoryRef.current.get(previewKey(profile, sessionId));
      if (entry && entry.runtime === runtime && entry.owner === sessionId) {
        previewMemoryRef.current.delete(previewKey(profile, sessionId));
        previewMemoryRef.current.set(previewKey(profile, sessionId), entry);
        setTranscriptPreview({ ...entry, generation: transition.generation, transport: previewTransport, tools: [] });
      }
      if (!deniedAtStart && !reconnect && !afterDisconnect && typeof runtime.sessions.getLatestMessages === 'function') {
        Promise.resolve().then(async () => {
          const messages = await fetchPreviewExchange({ sessionId, profile, signal: controller.signal,
            fetchMessages: runtime.sessions.getLatestMessages, isCurrent: previewCurrent });
          if (!previewCurrent() || !messages.length) return;
          freshPreview = messages;
          readingTokenRef.current = token;
          setReadingToken(token);
          setLatestPreview({ messages, runtime, profile, owner: sessionId, generation: transition.generation, transport: previewTransport });
        }).catch(error => {
          if (previewFinished || controller.signal.aborted || !transition.isCurrent() ||
              profileAuthorizationEpoch(profile) !== authorizationEpoch || busyViewRef.current.runtime !== runtime ||
              busyViewRef.current.profile !== profile || transportGenerationRef.current !== previewTransport) return;
          setLatestPreview(null);
          if (/^(401|403):/.test(String(error?.message || ''))) {
            previewDenied = true;
            denyProfileAuthorization(profile);
            invalidateReading();
          }
        });
      }
      const finishRebind = reconnect ? pendingRebindRef.current?.(transition.generation, sessionId) : null;
      let sameBinding = true;
      let reboundLiveId = null;
      hydrationRef.current = null;
      const transitionCurrent = transition.isCurrent;
      let hydration = null;
      let restored = false;
      let resumeIssued = false;
      const isCurrent = () => profileAuthorizationEpoch(profile) === authorizationEpoch && transitionCurrent() && (!hydration ||
        (hydrationRef.current === hydration && hydration.transport === transportGenerationRef.current &&
         busyViewRef.current.runtime === runtime && busyViewRef.current.profile === profile));
      const openedAt = Date.now();
      let warm = false;
      let cached = null;
      setPendingModel(null);
      try {
        await ensureConnected();
        if (!isCurrent()) return null;
        if (previewDenied) throw new Error('Session authorization failed');
        hydration = { runtime, profile, generation: transition.generation,
          transport: transportGenerationRef.current, startSequence: eventSequenceRef.current,
          lastSequence: eventSequenceRef.current, count: 0, liveId: null, owner: null, bound: false, events: [],
          priorLiveId: prior.liveSessionId, requestedId: sessionId };
        hydrationRef.current = hydration;

        // Resolve to the live session tip (compression continuations branch the
        // id). resolveResumeTarget refuses delegate/branch/reset children, which
        // the REST latest-descendant endpoint does not filter — resuming one of
        // those renders the sub-agent's internal transcript and poisons the
        // parent's transcript cache via aliasing.
        const authorizedLookup = fn => async (...args) => {
          try { return await fn(...args); }
          catch (error) {
            if (isCurrent() && /^(401|403):/.test(String(error?.message || ''))) denyProfileAuthorization(profile);
            throw error;
          }
        };
        const targetId = await resolveResumeTarget(sessionId, {
          getLatestDescendant: authorizedLookup(runtime.sessions.getLatestDescendant),
          getSession: authorizedLookup(runtime.sessions.get),
        });
        if (!isCurrent()) return null;
        if (deletionScope.ids.has(targetId)) throw new Error('Session was deleted');
        if (previewDenied) throw new Error('Session authorization failed');
        pendingSelectionRef.current = [sessionId, targetId];
        if (targetId !== sessionId) { controller.abort(); setTranscriptPreview(null); setLatestPreview(null); setSelectedSessionId(null); invalidateReading(); }

        // Bind the live session via WS. The RPC history projection lacks DB ids,
        // so we ignore result.messages here and fetch authoritative REST rows.
        resumeIssued = true;
        const result = await runtime.sessions.resume(targetId);
        if (!isCurrent()) return null;
        if (previewDenied) throw new Error('Session authorization failed');

        const liveSessionId = result.session_id;
        reboundLiveId = liveSessionId;
        const storedSessionId = resumeOwner(result, targetId, profile, liveAliasesRef.current[liveSessionId],
          prior.liveSessionId === liveSessionId && prior.storedSessionId);
        if (deletionScope.ids.has(liveSessionId) || deletionScope.ids.has(storedSessionId)) throw new Error('Session was deleted');
        const verified = Boolean(storedSessionId);
        if (storedSessionId !== sessionId) { invalidateProfileSession(profile, sessionId); controller.abort(); setTranscriptPreview(null); setLatestPreview(null); setSelectedSessionId(null); invalidateReading(); }
        hydration.liveId = liveSessionId;
        hydration.owner = storedSessionId;
        sameBinding = Boolean(verified && prior.storedSessionId && prior.storedSessionId === storedSessionId && !unverifiedOwnerRef.current);
        const pendingEvidence = reconnect && sameBinding ? prior : null;
        if (!sameBinding) {
          invalidateAttachmentOwner();
          liveAliasesRef.current = {};
          draftReasoningRef.current = '';
          setDraftReasoning('');
          setDraft(verified ? readViewDraft(storedSessionId) : '');
          setCommandNotice(verified ? 'Attachments from the previous chat were detached. Reattach them if needed.' : 'Session identity could not be verified. Retry opening it or start a new chat; reattach files if needed.');
        }
        unverifiedOwnerRef.current = !verified || deniedAtStart;
        setUnverifiedOwner(!verified || deniedAtStart);
        if (!verified) {
          setSelectedSessionId(null);
          invalidateReading();
          if (!reconnect && manualIntentRef.current.generation === intent) setSelectionRetry(sessionId);
          dispatch({ type: 'reset.session' });
          return null;
        }
        // Both reads belong to the verified owner and can run concurrently.
        pendingSelectionRef.current = [sessionId, targetId, liveSessionId, storedSessionId];
        const cacheRead = deniedAtStart ? Promise.resolve(null) : waitForPrefetchWrite(storedSessionId).then(() => readTranscript(cacheStore(), storedSessionId, profile));
        const rowRead = Promise.resolve().then(() => runtime.sessions.get(storedSessionId)).catch(error => {
          if (isCurrent() && /^(401|403):/.test(String(error?.message || ''))) denyProfileAuthorization(profile);
          return null;
        });
        const alternateResume = !Object.hasOwn(result, 'stored_session_id') &&
          !(result.info && Object.hasOwn(result.info, 'stored_session_id'));
        let title = result.info?.title || result.title || (alternateResume &&
          sessionsApi.sessions?.map(row => destinationTitle(row, storedSessionId, profile)).find(Boolean)) || '';
        transition.bind({
          liveSessionId, storedSessionId, title,
          model: result.info?.model,
          provider: result.info?.provider,
          reasoningEffort: result.info?.reasoning_effort,
          reasoningWire: result.info?.reasoning_effort_wire,
          ...(typeof result.running === 'boolean' ? { running: result.running } : {}),
        });
        if (!reconnect && manualIntentRef.current.generation === intent) manualIntentRef.current.pending = false;
        // Seed known tool identities before folding pre-bind observations. Only
        // the verified binding may claim them; no gateway callbacks run again.
        if (pendingEvidence) dispatch({ type: 'history.loaded', payload: {
          messages: [], pendingEvidence, preserveActivity: true,
        } });
        hydration.bound = true;
        hydration.previewInvalid = false;
        rebindRequiredRef.current = false;
        setRebindRequired(false);
        if (sameBinding || !prior.liveSessionId || prior.liveSessionId !== liveSessionId) {
          for (const event of hydration.events) {
            if (event.session_id !== liveSessionId) continue;
            hydration.lastSequence = ++eventSequenceRef.current;
            hydration.previewInvalid = true;
            const submission = submissionEvidenceRef.current;
            if (sameBinding && submission?.runtime === runtime && submission.current() &&
                isSubmissionEvidence(event, submission)) submission.observed = true;
            dispatch({ type: 'event', payload: event });
          }
        }
        hydration.events = [];
        if (sameBinding && submissionEvidenceRef.current?.runtime === runtime)
          submissionEvidenceRef.current.sessionId = liveSessionId;

        const hot = previewMemoryRef.current.get(previewKey(profile, storedSessionId));
        if (!deniedAtStart && hot && hot.runtime === runtime && hot.owner === storedSessionId &&
            verifiedProfilesRef.current.has(profile) && verifiedRostersRef.current.get(profile)?.has(storedSessionId) &&
            hydration.count <= 128 && !hydration.previewInvalid && hydration.lastSequence === hydration.startSequence) {
          const messages = normalizeHistoryMessages(hot.messages);
          setTranscriptPreview({ runtime, profile, generation: transition.generation,
            transport: hydration.transport, owner: storedSessionId, messages,
            tools: toolsFromNormalizedHistory(messages), title: title || hot.title || '' });
        }
        cached = await cacheRead;
        if (!isCurrent()) return null;
        if (previewDenied) throw new Error('Session authorization failed');
        title ||= cached?.title || '';
        if (!reconnect && !afterDisconnect && cached?.messages?.length && hydration.count <= 128 && !hydration.previewInvalid && hydration.lastSequence === hydration.startSequence) {
          const messages = normalizeHistoryMessages(cached.messages);
          warm = true;
          if (!freshPreview) setTranscriptPreview({ runtime, profile, generation: transition.generation,
            transport: hydration.transport, owner: storedSessionId, messages,
            tools: toolsFromNormalizedHistory(messages), title: title || cached.title || '' });
        }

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
        const sessionRow = await rowRead;
        if (!isCurrent()) return null;
        if (previewDenied) throw new Error('Session authorization failed');
        if (alternateResume) title ||= destinationTitle(sessionRow, storedSessionId, profile);
        // Cold stats: the REST row carries lifetime token/cost/count columns
        // the live usage ticker never reports (resumed + ended sessions).
        dispatch({ type: 'stats.cold', payload: sessionRow });

        const identity = {};
        const previewDiffers = () => {
          if (!freshPreview || !cached) return false;
          const answer = freshPreview.at(-1);
          const old = projectPreviewExchange(cached.messages || []).at(-1);
          return !old || answer.id !== old.id || answer.content !== old.content;
        };
        let reconciliation = await reconcileTranscript({
          cached: previewDiffers() ? null : cached,
          sessionRow,
          storedSessionId,
          profile,
          rpcMessages: deniedAtStart ? undefined : result.messages,
          isCurrent,
          fetchMessages: runtime.sessions.getMessages,
          identity,
        });
        if (!isCurrent()) return null;
        if (previewDenied) throw new Error('Session authorization failed');
        if (reconciliation.mode === 'skip' && previewDiffers()) {
          reconciliation = await reconcileTranscript({ cached: null, sessionRow: null, storedSessionId,
            profile, rpcMessages: result.messages, isCurrent, fetchMessages: runtime.sessions.getMessages, identity });
          if (!isCurrent()) return null;
          if (previewDenied) throw new Error('Session authorization failed');
        }
        // The reducer is the bounded live projection; no events are replayed.
        // A burst makes the snapshot boundary uncertain, so attempt exactly one
        // fresh full REST read and keep the observed projection either way.
        const overflow = hydration.count > 128;
        if (overflow) {
          try {
            reconciliation = await reconcileTranscript({
              cached: null, sessionRow: null, storedSessionId: hydration.owner, profile,
              isCurrent, fetchMessages: runtime.sessions.getMessages, identity,
            });
          } catch (error) { if (error?.code === 'HERMES_TRANSCRIPT_IDENTITY' || /^(401|403):/.test(String(error?.message || ''))) throw error; /* Keep the first result and surface uncertainty. */ }
          if (!isCurrent()) return null;
          if (previewDenied) throw new Error('Session authorization failed');
        }
        setTranscriptPreview(null);
        previewFinished = true;
        controller.abort();
        setLatestPreview(null);
        if (reconciliation.status === 'rpc-fallback') {
          dispatch({
            type: 'history.loaded',
            payload: {
              messages: reconciliation.messages,
              title,
              provisional: true,
              preserveActivity: true,
              pendingEvidence,
              preserveCurrentEvidence: overflow || hydration.lastSequence > hydration.startSequence,
              hydrationUncertain: overflow || Boolean(pendingEvidence?.hydrationUncertain),
            },
          });
          dispatchPendingPrompts(result, liveSessionId);
          setDraft(readViewDraft(storedSessionId));
          return result;
        }

        const { messages, cursor, mode: syncMode } = reconciliation;
        if (deniedAtStart && syncMode === 'replace' && identity.servingProfile) {
          clearProfileAuthorizationDenial(profile);
          unverifiedOwnerRef.current = false;
          setUnverifiedOwner(false);
        }

        if (verifiedProfilesRef.current.has(profile) &&
            (identity.servingProfile === verifiedProfilesRef.current.get(profile) || (syncMode === 'skip' && !identity.servingProfile && reconciliation.cacheValidated)) &&
            hydration.lastSequence === hydration.startSequence && !hydration.previewInvalid) {
          rememberPreview(storedSessionId, messages, title, runtime, profile);
        }

        dispatch({
          type: 'history.loaded',
          payload: {
            messages,
            title,
            storedSessionId,
            preserveActivity: true,
            pendingEvidence,
            preserveCurrentEvidence: overflow || hydration.lastSequence > hydration.startSequence,
            hydrationUncertain: overflow || Boolean(pendingEvidence?.hydrationUncertain),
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
          { profile },
        );
        if (!isCurrent()) return null;
        if (previewDenied) throw new Error('Session authorization failed');
        markSync(cacheStore(), 'agent-open', {
          warm,
          openMs: warm ? undefined : Date.now() - openedAt,
          reconcileMs: Date.now() - openedAt,
          mode: syncMode,
        });

        if (afterDisconnect && result.running !== true) {
          dispatch({ type: 'mark.interrupted', payload: { onlyIfUnsettled: true } });
        }

        setDraft(readViewDraft(storedSessionId));
        // The view and draft are already bound; sidebar refresh is nonfatal.
        Promise.resolve().then(() => {
          if (transitionCurrent() && hydration.transport === transportGenerationRef.current &&
              busyViewRef.current.runtime === runtime && busyViewRef.current.profile === profile) return refreshSessions();
        }).catch(() => {});
        return result;
      } catch (error) {
        if (isCurrent() && error?.code === 'HERMES_TRANSCRIPT_IDENTITY') invalidateProfileSession(profile, sessionId);
        if (isCurrent() && /^(401|403):/.test(String(error?.message || ''))) denyProfileAuthorization(profile);
        if (!transitionCurrent()) return null;
        if (!reconnect && manualIntentRef.current.generation === intent) setSelectionRetry(sessionId);
        setSelectedSessionId(null);
        invalidateReading();
        setTranscriptPreview(null);
        transition.restore(`Could not open session — ${error?.message || error}`, {
          unsafe: resumeIssued || unverifiedOwnerRef.current || profileAuthorizationDenied(profile) || deletionScope.ids.has(prior.storedSessionId) || deletionScope.ids.has(prior.liveSessionId),
        });
        restored = true;
        throw error;
      } finally {
        if (!reconnect && manualIntentRef.current.generation === intent) manualIntentRef.current.pending = false;
        if (transitionCurrent()) pendingSelectionRef.current = [];
        previewFinished = true;
        controller.abort();
        if (previewRequestRef.current === controller) previewRequestRef.current = null;
        if (previewScopeRef.current === previewScope) previewScopeRef.current = null;
        if (deletionScopeRef.current === deletionScope) deletionScopeRef.current = null;
        setLatestPreview(current => current?.generation === transition.generation ? null : current);
        const current = isCurrent();
        if (!restored && transitionCurrent() && hydration && !hydration.bound && !current) {
          setSelectedSessionId(null);
          if (!reconnect && manualIntentRef.current.generation === intent) setSelectionRetry(sessionId);
          invalidateReading();
          transition.restore('Connection changed while opening the session. Retry to reconnect.', { unsafe: resumeIssued || unverifiedOwnerRef.current });
        }
        if (hydrationRef.current === hydration) hydrationRef.current = null;
        transition.finish();
        finishRebind?.(sameBinding && current, reboundLiveId);
        if (restored && !resumeIssued && rebindRequiredRef.current && prior.storedSessionId && !deletionScope.ids.has(prior.storedSessionId) &&
            runtime.connectionState === 'open' && transitionCurrent()) {
          Promise.resolve().then(() => {
            if (transitionCurrent() && rebindRequiredRef.current) return resumeSessionRef.current?.(prior.storedSessionId, { reconnect: true });
          }).catch(() => {});
        }
      }
    },
    [
      cacheStore,
      sessionTransitions,
      invalidateProfileSession,
      invalidateReading,
      invalidateAttachmentOwner,
      dispatchPendingPrompts,
      ensureConnected,
      profile,
      refreshSessions,
      runtime,
      sessionsApi.sessions,
      waitForPrefetchWrite,
      rememberPreview,
      setPendingModel,
      setDraftReasoning,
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
      if (profileAuthorizationDenied(profile) || unverifiedOwnerRef.current || rebindRequiredRef.current || sendLockRef.current || switchingRef.current || reasoningLockRef.current) throw new Error('A submission or session switch is already in progress');
      const parsed = parseChatInput(text, commandCatalog);
      if (parsed.kind === 'message' && !parsed.text && !attachments.length) return;
      sendLockRef.current = true;
      const pgen = profileGenRef.current;
      const submissionOwner = attachmentOwnerRef.current;
      const draftRevision = draftRevisionRef.current;
      const originDraftKey = stateRef.current.storedSessionId || 'new';
      const submittedDraft = String(text || '');
      const originStamp = draftMemoryRef.current.capture(profile, originDraftKey);
      let destinationStamp = null;
      const consumeOrigin = () => {
        const consumedOrigin = originStamp.value === submittedDraft && draftMemoryRef.current.consume(originStamp);
        const consumedDestination = destinationStamp && draftMemoryRef.current.consume(destinationStamp);
        const view = stateRef.current;
        if (busyViewRef.current.runtime === runtime && busyViewRef.current.profile === profile &&
            ((consumedOrigin && view.storedSessionId === originStamp.key) ||
             (consumedDestination && view.storedSessionId === destinationStamp.key))) setDraft('');
        return consumedOrigin || consumedDestination;
      };
      let gen = sessionGenRef.current;
      const current = () => submissionIsCurrent({ profileGeneration: pgen, sessionGeneration: gen, attachmentOwner: submissionOwner, profileRef: profileGenRef, sessionRef: sessionGenRef, attachmentRef: attachmentOwnerRef });
      function clearSubmittedDraft(destinationKey) {
        const consumed = consumeOrigin();
        if (!consumed || !current() || draftRevision !== draftRevisionRef.current) return;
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
            writeViewDraft(stateRef.current.storedSessionId || 'new', '');
            setDraft('');
          }
          return;
        }
        await ensureConnected();
        if (!current()) throw new Error('Session changed; message not sent.');
        let liveSessionId = stateRef.current.liveSessionId;
        let storedSessionId = stateRef.current.storedSessionId;
        if (!liveSessionId) {
          const creation = createSession({ preserveAttachmentOwner: true });
          gen = sessionGenRef.current;
          const created = await creation;
          if (!created || pgen !== profileGenRef.current || created.generation !== sessionGenRef.current) throw new Error('Session changed; message not sent.');
          gen = created.generation;
          if (created.modelSwitchBlocked) throw new Error(created.modelSwitchBlocked);
          liveSessionId = created.session_id;
          storedSessionId = created.stored_session_id || created.session_id;
          const latestOrigin = draftMemoryRef.current.capture(profile, originDraftKey);
          const destination = draftMemoryRef.current.capture(profile, storedSessionId);
          if (originStamp.value === submittedDraft && latestOrigin.revision === originStamp.revision &&
              latestOrigin.value === originStamp.value && !destination.value) {
            draftMemoryRef.current.write(profile, storedSessionId, submittedDraft);
            destinationStamp = draftMemoryRef.current.capture(profile, storedSessionId);
          }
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
        const turnBound = attachments.some(isPastedImage);
        const images = attachments.filter(file => String(file.type || '').startsWith('image/'));
        const { extractedBlocks, imagePayloads = [], attachmentErrors } = await prepareAttachments(attachments, {
          turnBound,
          attachImage: image => {
            if (!current()) throw new Error('Session changed');
            return runtime.prompt.attachImage(liveSessionId, image);
          },
        });
        if (!current()) throw new Error('Session changed; message not sent.');
        if (attachmentErrors.length) throw new Error(`Could not read attachments: ${attachmentErrors.join('; ')}`);
        const evidence = { runtime, sessionId: liveSessionId, current, observed: false,
          previousToolIds: new Set(stateRef.current.tools.map((tool) => tool.tool_id)) };
        submissionEvidenceRef.current = evidence;
        let rebindWait = Promise.resolve();
        const rebind = (generation, id) => {
          if (pgen !== profileGenRef.current || submissionOwner !== attachmentOwnerRef.current ||
              ![liveSessionId, storedSessionId].includes(id)) return;
          gen = generation;
          let release;
          rebindWait = new Promise(resolve => { release = resolve; });
          return (valid, reboundLiveId) => {
            if (gen === generation) {
              if (!valid) gen = -1;
              else evidence.sessionId = reboundLiveId;
            }
            release();
          };
        };
        const waitForRebind = async () => {
          let pending;
          do { pending = rebindWait; await pending; } while (pending !== rebindWait);
        };
        pendingRebindRef.current = rebind;
        await submitTurn({
          imageSubmission: turnBound,
          hasEvidence: () => evidence.observed,
          dispatch: (action) => { if (current()) dispatch(action); },
          id: `user-${Date.now()}-${Math.random().toString(36).slice(2)}`,
          text: parsed.kind === 'extension' ? submittedDraft : parsed.text,
          attachments: attachments.map(({ name, type, size }) => ({ name, type, size })),
          submit: async () => {
            const input = promptText + extractedBlocks.join('') || (images.length ? '(attached image)' : '(attached file)');
            if (!current() || submissionOwner !== attachmentOwnerRef.current) throw new Error('Session changed; message not sent.');
            let receipt;
            try {
              receipt = turnBound
                ? await runtime.prompt.submitImages(liveSessionId, input, imagePayloads)
                : await runtime.prompt.submit(liveSessionId, input);
            } finally { await waitForRebind(); }
            if (receipt?.status === 'rejected') { const error = new Error('Hermes rejected this turn.'); error.definiteRejection = true; throw error; }
          },
        });
        if (!current()) { consumeOrigin(); return; }
        // Once acknowledged, local housekeeping must never look like a failed
        // submission to the composer, which would restage the attachments.
        await finishAcknowledgedTurn({
          clearDraft: () => clearSubmittedDraft(storedSessionId),
          refreshSessions,
        });
      } catch (error) {
        if (!current()) {
          if (error?.code === 'HERMES_SUBMISSION_UNKNOWN') consumeOrigin();
          if (submissionOwner !== attachmentOwnerRef.current) throw supersededSubmissionError();
          throw error;
        }
        if (current()) {
          if (error?.code === 'HERMES_SUBMISSION_UNKNOWN') {
            clearSubmittedDraft(stateRef.current.storedSessionId);
            setCommandNotice(error.message);
            throw error;
          }
          setCommandNotice(error?.message || 'Submission failed.');
          const destination = stateRef.current.storedSessionId || 'new';
          if (destination !== originDraftKey && originStamp.value === submittedDraft)
            draftMemoryRef.current.consume(originStamp);
          if (draftRevision === draftRevisionRef.current) {
            writeViewDraft(destination, submittedDraft);
            setDraft(submittedDraft);
          }
        }
        throw error;
      } finally {
        submissionEvidenceRef.current = null;
        pendingRebindRef.current = null;
        sendLockRef.current = false;
      }
    },
    [commandCatalog, createSession, ensureConnected, refreshSessions, runtime, profile, renameSessionInList],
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
      if (unverifiedOwnerRef.current || rebindRequiredRef.current || switchingRef.current || reasoningLockRef.current || (options.requireCanonical && sendLockRef.current)) {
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

        const voiceAuthorizationEpoch = profileAuthorizationEpoch(profile);
        const isCurrent = () => profileAuthorizationEpoch(profile) === voiceAuthorizationEpoch && !profileAuthorizationDenied(profile) && profileGeneration === profileGenRef.current &&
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
                onAuthorizationFailure: denyProfileAuthorization,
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
          if (receipt?.status === 'rejected') { const error = new Error('Hermes rejected this turn.'); error.definiteRejection = true; throw error; }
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
      if (busyViewRef.current.runtime !== runtime || busyViewRef.current.profile !== profile) return;
      const pgen = profileGenRef.current;
      const gen = sessionGenRef.current;
      await renameSessionInList(sessionId, title);
      if (pgen !== profileGenRef.current || gen !== sessionGenRef.current || busyViewRef.current.runtime !== runtime || busyViewRef.current.profile !== profile) return;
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
    [renameSessionInList, runtime, profile],
  );

  const removeSession = useCallback(
    async (sessionId) => {
      if (busyViewRef.current.runtime !== runtime || busyViewRef.current.profile !== profile) return;
      await removeSessionFromList(sessionId);
    },
    [removeSessionFromList, runtime, profile],
  );

  const updateDraft = useCallback((value) => {
    if (switchingRef.current || unverifiedOwnerRef.current) return;
    draftRevisionRef.current += 1;
    setDraft(value);
    writeViewDraft(stateRef.current.storedSessionId || 'new', value);
  }, []);

  // A busy acknowledgement belongs to the captured view, not to the turn that
  // happened to be running when it was submitted. A later edit is separate.
  const submitBusyMessage = useCallback((action, text, context) => {
    if (unverifiedOwnerRef.current) return Promise.resolve({ kind: 'blocked' });
    const currentState = stateRef.current;
    let liveId = currentState.liveSessionId;
    const storedId = currentState.storedSessionId;
    const originDraftKey = storedId || 'new';
    const originDraft = draft;
    const originStamp = draftMemoryRef.current.capture(profile, originDraftKey);
    const draftRevision = draftRevisionRef.current;
    const profileGen = profileGenRef.current;
    let sessionGen = sessionGenRef.current;
    const stamp = { runtime, profile, profileGen, sessionGen, liveId };
    const owned = () => profileGenRef.current === profileGen &&
      sessionGenRef.current === sessionGen && busyViewRef.current.runtime === runtime &&
      busyViewRef.current.profile === profile && !switchingRef.current &&
      stateRef.current.liveSessionId === liveId;
    const consume = () => {
      if (text !== originDraft) return;
      const consumed = originStamp.value === originDraft && draftMemoryRef.current.consume(
        originStamp);
      if (consumed && busyViewRef.current.runtime === runtime && busyViewRef.current.profile === profile &&
          stateRef.current.storedSessionId === originStamp.key) setDraft('');
    };
    let rebindWait = Promise.resolve();
    const rebind = (generation, id) => {
      if (profileGenRef.current !== profileGen || ![liveId, storedId].includes(id)) return;
      sessionGen = generation;
      stamp.sessionGen = generation;
      const scope = busyCanonicalScopeRef.current;
      if (scope && scope.runtime === runtime && scope.profileGen === profileGen && scope.liveId === liveId)
        scope.sessionGen = generation;
      let release;
      rebindWait = new Promise(resolve => { release = resolve; });
      return (valid, reboundLiveId) => {
        if (sessionGen !== generation) { release(); return; }
        if (!valid) sessionGen = -1;
        else {
          liveId = reboundLiveId;
          stamp.liveId = reboundLiveId;
          if (scope && scope.runtime === runtime && scope.profileGen === profileGen) scope.liveId = reboundLiveId;
        }
        release();
      };
    };
    const waitForRebind = async () => {
      let pending;
      do { pending = rebindWait; await pending; } while (pending !== rebindWait);
    };
    pendingRebindRef.current = rebind;
    return runBusyInput({ action, state: currentState, context, text,
      switching: switchingRef.current, modelSwitching: modelsApiRef.current?.switching !== false,
      runtime, profile, profileGen, sessionGen, draftRevision, originDraft, storedId,
      lock: sendLockRef, scope: busyCanonicalScopeRef, owned,
      consume, consumeDetached: consume, waitForRebind,
      notice: setCommandNotice,
      setSubmitting: (active) => {
        if (active) setBusyPending(stamp);
        else setBusyPending((pending) => releaseBusyPending(pending, stamp));
      },
    }).finally(() => {
      if (owned() && canonicalAliveRef.current) setCanonicalRefreshSignal((value) => value + 1);
      if (pendingRebindRef.current === rebind) pendingRebindRef.current = null;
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
    (name, storedId = null, create = false) => {
      const next = name || '';
      if (next === profileName && !profileTargetRef.current) {
        if (storedId) void resumeSessionRef.current?.(storedId).catch(() => {});
        else if (create) void createSession().catch(() => {});
        return;
      }
      profileGenRef.current += 1;
      manualIntentRef.current.generation += 1;
      manualIntentRef.current.pending = Boolean(storedId || create);
      profileTargetRef.current = storedId || create ? { profile: next, storedId, create, generation: manualIntentRef.current.generation } : null;
      setProfileTargetVersion(value => value + 1);
      pendingSelectionRef.current = [];
      setSelectionRetry(null);
      invalidateReading();
      previewRequestRef.current?.abort();
      setLatestPreview(null);
      setSelectedSessionId(null);
      unverifiedOwnerRef.current = false;
      setUnverifiedOwner(false);
      rebindRequiredRef.current = false;
      setRebindRequired(false);
      liveAliasesRef.current = {};
      invalidateAttachmentOwner();
      hydrationRef.current = null;
      sessionTransitions.resetForProfile();
      setCommandNotice('');
      dispatch({ type: 'reset.session', payload: { profile: next } });
      setPendingModel(null);
      draftReasoningRef.current = '';
      setDraftReasoning('');
      setReasoningError(null);
      setDraft(draftMemoryRef.current.read(next, 'new'));
      setProfileName(next);
      savePanelState({ ...loadPanelState(), hermesProfile: next });
    },
    [profileName, createSession, sessionTransitions, setProfileTargetVersion, setPendingModel, setProfileName, invalidateAttachmentOwner, invalidateReading, setDraftReasoning, setReasoningError, setUnverifiedOwner, setSelectionRetry],
  );

  useEffect(() => {
    const target = profileTargetRef.current;
    if (!target || target.profile !== profile || target.generation !== manualIntentRef.current.generation) return;
    profileTargetRef.current = null;
    if (target.create) void createSession().catch(() => {});
    else void resumeSessionRef.current?.(target.storedId).catch(() => {});
  }, [profile, runtime, createSession, profileTargetVersion]);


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

  const setReasoning = useCallback(async (level) => {
    if (!['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(level)) return;
    const currentState = stateRef.current;
    if (reasoningLockRef.current || sendLockRef.current || switchingRef.current ||
        currentState.running || currentState.connectionState !== 'open' || modelsApiRef.current?.switching || modelsApiRef.current?.queued) return;
    if (!currentState.liveSessionId && !currentState.storedSessionId) {
      draftReasoningRef.current = level;
      setDraftReasoning(level);
      setReasoningError(null);
      return;
    }
    if (!level || !currentState.liveSessionId || currentState.reasoningEffort === null) return;
    const sessionId = currentState.liveSessionId;
    const pgen = profileGenRef.current;
    const gen = sessionGenRef.current;
    const owned = () => pgen === profileGenRef.current && gen === sessionGenRef.current &&
      stateRef.current.liveSessionId === sessionId && runtime.connectionState === 'open';
    reasoningLockRef.current = true;
    const operation = { pgen, gen };
    setReasoningOperation(operation);
    setReasoningError(null);
    try {
      await runtime.config.setReasoning(sessionId, level);
      if (owned()) dispatch({ type: 'reasoning.applied', payload: { sessionId, level } });
    } catch (error) {
      if (owned()) setReasoningError({ pgen, gen, message: error?.message || 'Reasoning change failed.' });
    } finally {
      reasoningLockRef.current = false;
      setReasoningOperation(previous => previous === operation ? null : previous);
    }
  }, [runtime, setDraftReasoning, setReasoningError, setReasoningOperation]);


  useEffect(() => {
    settleModelSwitchRef.current = modelsApi.settlePendingSwitch;
  }, [modelsApi.settlePendingSwitch]);

  // Derive eligibility from this render, not the effect-synchronized refs.
  const canonicalEligible = useMemo(() => {
    if (!busyCanonicalScopeRef.current || state.running) return false;
    return canonicalRefreshEligible({ runtime, profile, profileGen: profileGenRef.current,
      sessionGen: sessionGenRef.current, liveSessionId: state.liveSessionId,
      storedSessionId: state.storedSessionId, switching: switchingRef.current,
      blocked: profileAuthorizationDenied(profile) || sendLockRef.current || busySubmitting || modelsApi.switching !== false, state });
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
    if (verifiedProfilesRef.current.has(pending.scope.profile) && pending.snapshot.profile === verifiedProfilesRef.current.get(pending.scope.profile)) {
      rememberPreview(pending.scope.storedSessionId, pending.snapshot.messages, view.state.title, pending.scope.runtime, pending.scope.profile);
    }
    writeTranscript(cacheStore(), pending.scope.storedSessionId, {
      messages: pending.snapshot.messages, title: view.state.title,
    }, { profile: pending.scope.profile }).then(() => {
      if (!stillCurrent()) return;
      if (!pending.marker.trackLaterTurns) busyCanonicalScopeRef.current = null;
      pendingCanonicalCommitRef.current = null;
    }).catch(() => {
      if (stillCurrent()) setCommandNotice('Reopen the chat and check its history before sending again.');
    });
  }, [state.canonicalRefreshReceipt, canonicalEligible, getCanonicalView, cacheStore, rememberPreview]);

  return {
    state,
    selectedSessionId,
    selectionRetry,
    readingToken: readingTokenRef.current === readingToken ? readingToken : null,
    readingTokenIsCurrent: (token) => Boolean(token && readingTokenRef.current === token &&
      token.runtime === busyViewRef.current.runtime && token.profile === busyViewRef.current.profile &&
      token.generation === sessionGenRef.current && token.transport === transportGenerationRef.current &&
      !unverifiedOwnerRef.current),
    recentAnswer: latestPreview && latestPreview.runtime === runtime && latestPreview.profile === profile &&
      latestPreview.generation === sessionGenRef.current && latestPreview.transport === transportGenerationRef.current &&
      !unverifiedOwnerRef.current ? latestPreview.messages.at(-1) : null,
    transcriptPreview: transcriptPreview && transcriptPreview.runtime === runtime &&
      transcriptPreview.profile === profile && transcriptPreview.generation === sessionGenRef.current &&
      transcriptPreview.transport === transportGenerationRef.current && !unverifiedOwnerRef.current &&
      (state.storedSessionId === transcriptPreview.owner || (switchingRef.current && pendingSelectionRef.current[0] === transcriptPreview.owner))
      ? transcriptPreview : null,
    nativeActivity,
    attachmentOwner,
    unverifiedOwner: profileAuthorizationDenied(profile) || unverifiedOwner || rebindRequired,
    attachmentIsCurrent: (owner) => owner === attachmentOwnerRef.current && !switchingRef.current && !unverifiedOwnerRef.current && !rebindRequiredRef.current,
    attachmentStillOwned: (owner) => owner === attachmentOwnerRef.current,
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
    invalidateProfileSession,
    onSessionDeleted,
    getDeletionGeneration,
    profiles: profilesApi.profiles,
    profilesLoading: profilesApi.loading,
    selectProfile,
    sidebarRuntime: getRuntime,
    sidebarCacheStore: cacheStore,
    pendingModel,
    models: modelsApi.models,
    currentModel: modelsApi.currentModel,
    currentTier: modelsApi.currentTier,
    currentProvider: modelsApi.currentProvider,
    modelConfirmation: modelsApi.confirmation,
    respondToModelSwitch: modelsApi.respondToSwitch,
    modelNotice: modelsApi.notice,
    modelQueued: modelsApi.queued,
    modelsLoading: modelsApi.loading,
    modelSwitching: modelsApi.switching,
    switchModel: modelsApi.switchModel,
    draftReasoning,
    setReasoning,
    reasoningChanging: Boolean(reasoningOperation && reasoningOperation.pgen === profileGenRef.current && reasoningOperation.gen === sessionGenRef.current),
    reasoningError: reasoningError && reasoningError.pgen === profileGenRef.current && reasoningError.gen === sessionGenRef.current ? reasoningError.message : '',
  };
}
