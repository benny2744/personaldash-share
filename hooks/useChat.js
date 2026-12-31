'use client';

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createHermesRuntime } from '@/lib/agents/hermesRuntime';
import { pruneIfNeeded } from '@/lib/cache/manager';
import { getLocalStore } from '@/lib/cache/localStore';
import { isPastedImage, prepareAttachments } from '@/lib/hermes/attachments';
import { eligibleBusyInput } from '@/lib/hermes/busyInput';
import { answerApproval, answerClarify, answerSecret } from '@/lib/hermes/chat/answers';
import { createChat, UNKNOWN_OUTCOME } from '@/lib/hermes/chat/chat';
import { createCopies } from '@/lib/hermes/chat/copies';
import { createDrafts } from '@/lib/hermes/chat/drafts';
import { chatReducer, createInitialChatState } from '@/lib/hermes/chatReducer';
import { createCommandCatalogCache } from '@/lib/hermes/commandCatalogCache';
import { parseChatInput, selectRunStatus } from '@/lib/hermes/commandStatus';
import { runExtensionCommand } from '@/lib/hermes/extensionCommands';
import { createSessionWithModel, findModelSelection } from '@/lib/hermes/modelSwitch';
import { loadLastChat, loadPanelState, saveLastChat, savePanelState } from '@/lib/hermes/panelState';
import { supersededSubmissionError } from '@/lib/hermes/submissionOwnership';
import {
  clearProfileAuthorizationDenial, denyProfileAuthorization, profileAuthorizationDenied,
  subscribeAuthorizationDenial, useHermesSessions,
} from './useHermesSessions';
import { useHermesConnection } from './useHermesConnection';
import { useHermesModels } from './useHermesModels';
import { useHermesProfiles } from './useHermesProfiles';
import { useNativeActivity } from './useNativeActivity';

const BUSY = 'A submission or session switch is already in progress';
const DENIED_NEW = 'Reopen a chat and verify its history before starting a new chat.';
const REASONING = ['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const CATALOG_CHANGED = ['skills.changed', 'commands.catalog.changed', 'catalog.changed'];
const HELP = 'Use /skills or /plugins to find a command, then type its name and request. Use /mcp to see servers and tool counts. Type // to send a literal slash.';
const noSnapshot = () => null;
const noDraft = () => '';

/**
 * The chat page on top of one chat object at a time (`lib/hermes/chat`). What
 * belongs to a chat lives in its object, so closing it is all a switch has to
 * clean up. This hook opens and closes them, and connects them to the gateway,
 * the sidebar and the composer.
 */
export function useChat() {
  const [{ runtimeFor, copies, drafts, catalogs, bindings, deletions }] = useState(() => {
    const runtimes = new Map();
    return {
      // Which stored chat each live session belongs to, across chat objects.
      bindings: new Map(),
      // Per profile, goes up on deletion so a slow list or prefetch is dropped.
      deletions: new Map(),
      // One runtime per profile. Only the open chat's is connected.
      runtimeFor(profile = '') {
        if (!runtimes.has(profile)) runtimes.set(profile, createHermesRuntime({ profile }));
        return runtimes.get(profile);
      },
      copies: createCopies(getLocalStore), drafts: createDrafts(), catalogs: createCommandCatalogCache(),
    };
  });
  const handlers = useRef({});
  const newChat = useCallback((options, side) => {
    const runtime = runtimeFor(options.profile);
    const owner = runtime.descriptor.profile || '';
    const chat = createChat({
      ...options, copies, side, bindings, runtime,
      // A denied profile shows nothing saved until Hermes confirms the chat.
      // Asked while the chat is still being created, so it cannot read `chat`.
      mayShowSaved: () => !profileAuthorizationDenied(owner),
      onVerified: () => handlers.current.verified(chat),
      onOpened: (id, from) => handlers.current.opened(chat, id, from),
      onDenied: denyProfileAuthorization,
      onMissing: id => handlers.current.forget(chat.profile, id),
      onMoved: id => handlers.current.show({ profile: chat.profile, id }),
    });
    return chat;
  }, [bindings, copies, runtimeFor]);
  const [chat, setChat] = useState(() => {
    const profile = loadPanelState().hermesProfile || '';
    return newChat({ profile }, { ...createInitialChatState(), taskStatusProfile: profile });
  });
  // The open chat, ahead of the render that shows it.
  const openRef = useRef(chat);
  const snapshot = useSyncExternalStore(chat.subscribe, chat.getSnapshot, chat.getSnapshot);
  const { runtime, profile } = chat;
  const { state, opening } = snapshot;
  const draft = useSyncExternalStore(drafts.subscribe, () => drafts.get(profile, snapshot.id).text, noDraft);
  // Denials are recorded outside React; this renders the page again when one changes.
  const [, setDenialRevision] = useState(0);
  const scopeDenied = profileAuthorizationDenied(profile);
  // Choices for a chat that does not exist yet.
  const [pendingModel, setPendingModel] = useState(null);
  const [draftReasoning, setDraftReasoning] = useState('');
  const [reasoningError, setReasoningError] = useState(null);
  const [catalogResult, setCatalogResult] = useState(null);
  const [catalogRevision, setCatalogRevision] = useState(0);

  // ── Opening and closing chats ───────────────────────────────────────────
  const show = useCallback((options) => {
    const { profile: owner } = options;
    const previous = openRef.current;
    let { side } = previous;
    if (previous.profile !== owner) {
      side = chatReducer(side, { type: 'reset.session', payload: { profile: owner } });
      savePanelState({ ...loadPanelState(), hermesProfile: owner });
    }
    previous.dispose();
    const next = newChat(options, side);
    openRef.current = next;
    setChat(next);
    setPendingModel(null);
    setDraftReasoning('');
    void next.sync();
    return next;
  }, [newChat]);

  const open = useCallback((owner, id) => {
    const current = openRef.current;
    if (current.profile !== owner || !current.owns(id)) return show({ profile: owner, id });
    void current.refresh();
    return current;
  }, [show]);

  const openNew = useCallback((owner) => {
    const current = openRef.current;
    const blank = current.profile === owner && !current.id && current.free;
    if (profileAuthorizationDenied(owner)) {
      const target = blank ? current : show({ profile: owner });
      target.note(DENIED_NEW);
      return target;
    }
    saveLastChat(owner, '');
    return blank ? current : show({ profile: owner });
  }, [show]);

  const forget = useCallback((owner, id) => {
    void copies.remove(owner, id);
    drafts.write(owner, id, '');
    if (loadLastChat(owner) === id) saveLastChat(owner, '');
    if (openRef.current.profile === owner && openRef.current.owns(id)) show({ profile: owner });
  }, [copies, drafts, show]);

  useEffect(() => subscribeAuthorizationDenial((owner) => {
    setDenialRevision(value => value + 1);
    saveLastChat(owner, '');
    void copies.removeAll(owner);
    if (openRef.current.profile === owner) show({ profile: owner });
  }), [copies, show]);

  // After a reload, reopen the chat that was open.
  useEffect(() => {
    const { profile: owner } = openRef.current;
    show({ profile: owner, id: loadLastChat(owner) || null, remembered: true });
    return () => openRef.current.dispose();
  }, [show]);

  // ── Gateway, sidebar and models ─────────────────────────────────────────
  const getActiveSessionIds = useCallback(() => [openRef.current.liveId, openRef.current.id], []);
  const canPrefetch = useCallback(() => openRef.current.runtime.connectionState === 'open', []);
  // Other chats are fetched ahead only once the open one is complete.
  const prefetchPaused = useCallback(() => Boolean(openRef.current.id) && !openRef.current.ready, []);
  const rememberPrefetched = useCallback((id, rows, title, _runtime, owner, hasMore) => {
    copies.remember(owner, id, { rows, title, hasMore });
  }, [copies]);
  const getDeletionGeneration = useCallback(owner => deletions.get(owner) || 0, [deletions]);
  const onSessionDeleted = useCallback((owner, id) => {
    deletions.set(owner, getDeletionGeneration(owner) + 1);
    forget(owner, id);
  }, [deletions, getDeletionGeneration, forget]);
  const sessionsApi = useHermesSessions({
    runtime, profile, cacheStore: getLocalStore, getActiveSessionIds, canPrefetch, prefetchPaused,
    onPrefetchSnapshot: rememberPrefetched, onAuthorizationFailure: denyProfileAuthorization,
    onSessionDeleted, getDeletionGeneration,
  });
  const { refreshSessions } = sessionsApi;
  const refreshList = useCallback(() => { void Promise.resolve(refreshSessions()).catch(() => {}); }, [refreshSessions]);

  const opened = useCallback((owner, id, from) => {
    if (openRef.current !== owner || owner.disposed) return;
    if (from !== id) drafts.move(owner.profile, from, id);
    // A new chat is remembered once Hermes has taken its first message.
    if (!from) return;
    saveLastChat(owner.profile, id);
  }, [drafts]);
  // Saved history read back from Hermes is what ends a denial.
  const verified = useCallback((owner) => {
    if (!clearProfileAuthorizationDenial(owner.profile)) return;
    setDenialRevision(value => value + 1);
  }, []);
  // Titles and order can have changed; this also starts the fetching ahead.
  useEffect(() => { if (snapshot.ready) refreshList(); }, [chat, snapshot.ready, refreshList]);

  useEffect(() => { handlers.current = { show, forget, opened, verified }; }, [show, forget, opened, verified]);

  const generation = useCallback(() => openRef.current.key, []);
  const applyModel = useCallback((sessionId, model, provider) => {
    openRef.current.dispatch({ type: 'model.applied', payload: { sessionId, model, provider } });
  }, []);
  const modelsApi = useHermesModels({
    runtime, currentModel: state.model, currentProvider: state.provider,
    sessionId: state.liveSessionId, storedSessionId: state.storedSessionId,
    ready: state.connectionState === 'open', generation: chat.key, getGeneration: generation,
    pendingModel, setPendingModel, onApplied: applyModel,
  });
  const modelsRef = useRef(modelsApi);
  useEffect(() => { modelsRef.current = modelsApi; }, [modelsApi]);

  const onConnectionState = useCallback((next) => {
    if (openRef.current.runtime !== runtime) return;
    catalogs.invalidate(runtime);
    if (next === 'open') setCatalogRevision(value => value + 1);
    openRef.current.connection(next);
  }, [catalogs, runtime]);
  const onEvent = useCallback((event) => {
    if (openRef.current.runtime !== runtime) return;
    modelsRef.current.handleModelEvent(event);
    if (CATALOG_CHANGED.includes(event?.type)) {
      catalogs.invalidate(runtime);
      setCatalogRevision(value => value + 1);
    }
    openRef.current.onEvent(event);
  }, [catalogs, runtime]);
  // Requests stay unclaimed: an error reply would settle them for every client
  // attached to the chat, including ones that could have answered.
  useEffect(() => runtime.onServerRequest((request) => {
    if (openRef.current.runtime === runtime) openRef.current.onRequest(request);
    return undefined;
  }), [runtime]);
  // A chat catches up by itself when the connection opens.
  const nothingToResume = useRef(null);
  const { bootstrapError, ensureConnected } = useHermesConnection({
    runtime, onConnectionState, onEvent, getSnapshot: noSnapshot, resumeSessionRef: nothingToResume,
    onConnected: refreshList, onInitialConnecting: sessionsApi.startInitialList,
  });
  // A bootstrap the server refuses never opens the socket, so deny here too.
  useEffect(() => {
    if (/bootstrap failed \((401|403)\)/.test(bootstrapError || '')) denyProfileAuthorization(profile);
  }, [bootstrapError, profile]);

  const nativeActivity = useNativeActivity(runtime, state.connectionState, {
    liveSessionId: state.liveSessionId, storedSessionId: state.storedSessionId,
    aliases: state.liveSessionId && state.storedSessionId ? { [state.liveSessionId]: state.storedSessionId } : {},
  });
  const profilesApi = useHermesProfiles({ runtime, ready: state.connectionState === 'open' });

  const connected = state.connectionState === 'open';
  const liveId = state.liveSessionId || '';
  useEffect(() => {
    if (!connected) return undefined;
    let alive = true;
    catalogs.load(runtime, liveId).then((catalog) => {
      if (alive) setCatalogResult({ runtime, liveId, revision: catalogRevision, catalog });
    });
    return () => { alive = false; };
  }, [catalogs, runtime, connected, liveId, catalogRevision]);
  const commandCatalog = connected && catalogResult?.runtime === runtime && catalogResult.liveId === liveId &&
    catalogResult.revision === catalogRevision ? catalogResult.catalog : null;

  // Housekeeping waits for the first open chat so it never delays one.
  const pruned = useRef(false);
  useEffect(() => {
    if (pruned.current || !snapshot.ready) return;
    pruned.current = true;
    Promise.resolve().then(() => pruneIfNeeded(getLocalStore())).catch(() => {});
  }, [snapshot.ready]);

  // ── Sending ─────────────────────────────────────────────────────────────
  const stillOpen = useCallback(() => { if (chat.disposed) throw supersededSubmissionError(); }, [chat]);

  /** Connect, and create the chat in Hermes if this is its first message. */
  const ready = useCallback(async () => {
    await ensureConnected();
    stillOpen();
    if (!chat.id) {
      const made = await chat.start(() => createSessionWithModel(runtime.sessions, pendingModel, () => !chat.disposed, draftReasoning));
      stillOpen();
      setPendingModel(null);
      setDraftReasoning('');
      const { model, provider } = made.result.info || {};
      const wanted = made.desiredProvider;
      // Some provider and model pairs only resolve by switching afterwards.
      if (pendingModel?.id && (model !== pendingModel.id || (!made.createdWithOverride && wanted && provider !== wanted))) {
        const outcome = await modelsRef.current.switchModel({ ...pendingModel, provider: wanted }, { sessionId: chat.liveId, reasoningEffort: draftReasoning });
        if (outcome.status === 'failed' || outcome.status === 'cancelled') {
          throw new Error(outcome.message || 'Model switch cancelled. Your message is still in the draft.');
        }
      }
    }
    await modelsRef.current.settlePendingSwitch?.();
    stillOpen();
  }, [chat, runtime, ensureConnected, stillOpen, pendingModel, draftReasoning]);

  const accepted = useCallback(() => {
    if (!chat.disposed) saveLastChat(profile, chat.id);
    refreshList();
  }, [chat, profile, refreshList]);

  /** Built-in commands. Resolves to the line to show, or null to keep the draft. */
  const runCommand = useCallback(async ({ kind, name, arg }) => {
    if (kind === 'unknown') {
      throw new Error(commandCatalog ? 'Unknown command. Use /skills, /plugins, or /mcp to see what is available.'
        : 'Command catalog unavailable. Reconnect to load plugin and skill commands.');
    }
    const { state: now } = chat.getSnapshot();
    switch (name) {
      case 'help': return HELP;
      case 'status': return selectRunStatus(now).join(' · ');
      case 'usage': return now.usage ? JSON.stringify(now.usage, null, 2) : 'Usage is not available for this session.';
      case 'compress': case 'compact': throw new Error('Manual compaction is unavailable in this chat.');
      case 'title':
        if (!chat.id || !arg) throw new Error('Use /title followed by a title in an open session.');
        await sessionsApi.renameSession(chat.id, arg);
        chat.dispatch({ type: 'session.bound', payload: { liveSessionId: chat.liveId, storedSessionId: chat.id, title: arg, model: now.model } });
        return 'Session renamed.';
      case 'model': {
        const model = findModelSelection(modelsRef.current.models?.groups, arg, now.provider);
        const outcome = await modelsRef.current.switchModel(model);
        if (outcome.status === 'failed') throw new Error(outcome.message);
        // Declined: keep what was typed.
        if (outcome.status === 'cancelled') return null;
        return outcome.status === 'pending' ? `${model.id} selected for the new chat.` : '';
      }
      default: return '';
    }
  }, [chat, commandCatalog, sessionsApi]);

  const sendMessage = useCallback(async (text, attachments = []) => {
    if (scopeDenied || !chat.free) throw new Error(BUSY);
    const parsed = parseChatInput(text, commandCatalog);
    if (parsed.kind === 'message' && !parsed.text && !attachments.length) return;
    const sent = drafts.get(profile, chat.id);
    const done = (notice) => { chat.note(notice); drafts.clear(profile, chat.id, sent); };
    if (parsed.kind === 'command' && ['new', 'reset'].includes(parsed.name) && !parsed.arg && !attachments.length) {
      done();
      openNew(profile).note('New chat.');
      return;
    }
    await chat.run('send', async () => {
      chat.note('');
      try {
        if (parsed.kind !== 'message' && attachments.length) throw new Error('Remove attachments before running a command.');
        if (parsed.kind === 'command' && ['new', 'reset'].includes(parsed.name)) throw new Error(`/${parsed.name} takes no arguments.`);
        if (parsed.kind === 'command' || parsed.kind === 'unknown') {
          const line = await runCommand(parsed);
          if (line !== null) done(line);
          return;
        }
        let prompt = parsed.text;
        const listing = ['skills', 'plugins', 'mcp'].includes(parsed.name);
        const extension = async (catalog) => {
          const result = await runExtensionCommand({ commands: runtime.commands, catalog, sessionId: chat.liveId, ...parsed, current: () => !chat.disposed });
          stillOpen();
          if (result.prompt) prompt = result.prompt;
          else done(result.notice);
          return Boolean(result.prompt);
        };
        if (parsed.kind === 'extension' && listing && !await extension(commandCatalog)) return;
        await ready();
        // A new chat can have a different project catalog once it exists.
        if (parsed.kind === 'extension' && !listing && !await extension(await catalogs.load(runtime, chat.liveId))) return;
        const turnBound = attachments.some(isPastedImage);
        const images = attachments.filter(file => String(file.type || '').startsWith('image/'));
        const attachedTo = chat.liveId;
        const moved = () => Object.assign(new Error('Session changed; message not sent.'), { preTurnRejected: true });
        const { extractedBlocks, imagePayloads = [], attachmentErrors } = await prepareAttachments(attachments, {
          turnBound,
          attachImage: image => {
            if (chat.disposed || chat.liveId !== attachedTo) throw moved();
            return runtime.prompt.attachImage(attachedTo, image);
          },
        });
        stillOpen();
        if (attachmentErrors.length) throw new Error(`Could not read attachments: ${attachmentErrors.join('; ')}`);
        const input = prompt + extractedBlocks.join('') || (images.length ? '(attached image)' : '(attached file)');
        const { uncertain } = await chat.send({
          text: parsed.kind === 'extension' ? String(text) : parsed.text, input, image: turnBound,
          attachments: attachments.map(({ name, type, size }) => ({ name, type, size })),
          submit: live => {
            if (turnBound) return runtime.prompt.submitImages(live, input, imagePayloads);
            // Picked images wait on the session they were attached to.
            if (images.length && live !== attachedTo) throw moved();
            return runtime.prompt.submit(live, input);
          },
        });
        done(uncertain ? UNKNOWN_OUTCOME : '');
        accepted();
      } catch (error) {
        stillOpen();
        chat.note(error?.message || 'Submission failed.');
        throw error;
      }
    });
  }, [chat, profile, runtime, scopeDenied, commandCatalog, catalogs, drafts, openNew, ready, runCommand, accepted, stillOpen]);

  // A voice request: the bubble and the saved row are what the user said. The
  // recent spoken exchange goes to the model only.
  const sendLiveTurn = useCallback(async (text, voiceContext = '', { requireCanonical = false, isCurrent = () => true } = {}) => {
    const spoken = String(text || '').trim();
    if (!spoken) throw new Error('Voice request is empty');
    if (scopeDenied || !chat.free) throw new Error(BUSY);
    return chat.run('send', async () => {
      await ready();
      if (!isCurrent()) throw new Error('Voice session ended');
      if (requireCanonical && chat.getSnapshot().state.running) throw new Error('Hermes is busy with another request');
      const { id } = await chat.send({ text: spoken, input: spoken,
        submit: live => runtime.prompt.submit(live, spoken, { surface: 'voice-live', voice_context: String(voiceContext || '').slice(0, 6000) }) });
      accepted();
      return { turnId: id, liveSessionId: chat.liveId, readResult: requireCanonical ? async () => {
        if (!isCurrent()) throw new Error('Voice session ended');
        return chat.replyTo(id);
      } : null };
    });
  }, [chat, runtime, scopeDenied, ready, accepted]);

  const sendBusy = useCallback(async (action, text, context) => {
    const eligible = eligibleBusyInput({ state: chat.getSnapshot().state, context, text,
      switching: scopeDenied || !chat.ready, modelSwitching: modelsRef.current.switching !== false, locked: !chat.free });
    if (!eligible.ok) return { kind: 'blocked' };
    const sent = drafts.get(profile, chat.id);
    return chat.run('busy', async () => {
      const outcome = await chat.sendBusy(action, eligible.text);
      if (outcome.kind !== 'rejected' && sent.text === text) drafts.clear(profile, chat.id, sent);
      chat.note(outcome.notice);
      return outcome;
    });
  }, [chat, profile, scopeDenied, drafts]);
  const queueMessage = useCallback((text, context) => sendBusy('queue', text, context), [sendBusy]);
  const steerMessage = useCallback((text, context) => sendBusy('steer', text, context), [sendBusy]);

  // Leave `text` out to regenerate. Resolves true once Hermes has accepted.
  const rewindMessage = useCallback(async (rowId, text) => {
    if (scopeDenied || !chat.free || chat.getSnapshot().state.running) throw new Error('Wait for Hermes to finish, then try again.');
    return chat.run('rewind', async () => {
      chat.note('');
      await modelsRef.current.settlePendingSwitch?.();
      const notice = await chat.rewind(rowId, text);
      chat.note(notice);
      refreshList();
      return !notice;
    });
  }, [chat, scopeDenied, refreshList]);

  const stop = useCallback(async () => {
    if (chat.liveId && runtime.connectionState === 'open') await runtime.sessions.interrupt(chat.liveId);
  }, [chat, runtime]);

  const setReasoning = useCallback(async (level) => {
    const { state: now } = chat.getSnapshot();
    if (!REASONING.includes(level) || !chat.free || now.running || now.connectionState !== 'open' ||
        modelsRef.current.switching || modelsRef.current.queued) return;
    setReasoningError(null);
    if (!chat.id) { setDraftReasoning(level); return; }
    if (!level || now.reasoningEffort === null) return;
    await chat.run('reasoning', async () => {
      const sessionId = chat.liveId;
      try {
        await runtime.config.setReasoning(sessionId, level);
        chat.dispatch({ type: 'reasoning.applied', payload: { sessionId, level } });
      } catch (error) {
        setReasoningError({ key: chat.key, message: error?.message || 'Reasoning change failed.' });
      }
    });
  }, [chat, runtime]);

  // ── The rest of what the page uses ──────────────────────────────────────
  const updateDraft = useCallback((value) => {
    if (openRef.current === chat && !chat.getSnapshot().opening) drafts.write(profile, chat.id, value);
  }, [chat, profile, drafts]);
  const resumeSession = useCallback(async (id) => {
    const target = open(profile, id);
    await ensureConnected();
    await target.settled();
    if (!target.disposed && !target.ready) throw new Error(target.getSnapshot().problem || 'Could not open this chat.');
  }, [open, profile, ensureConnected]);
  const selectSession = useCallback((owner, id) => { open(owner || '', id); }, [open]);
  const selectProfile = useCallback((owner, id = null, create = false) => {
    const next = owner || '';
    if (id) open(next, id);
    else if (create || openRef.current.profile !== next) openNew(next);
  }, [open, openNew]);
  const createSession = useCallback(() => { openNew(profile); }, [openNew, profile]);
  const renameSession = useCallback(async (id, title) => {
    await sessionsApi.renameSession(id, title);
    if (chat.owns(id)) chat.dispatch({ type: 'session.bound', payload: { liveSessionId: chat.liveId, storedSessionId: chat.id, title, model: chat.side.model } });
  }, [chat, sessionsApi]);
  const removeSession = sessionsApi.removeSession;

  // An open chat that is catching up can be read and typed in, but not sent to.
  const sendBlocked = Boolean(bootstrapError) || (Boolean(snapshot.id) && !opening && !snapshot.ready);
  const attachmentIsCurrent = useCallback((owner) => {
    const current = openRef.current;
    return owner === current.key && !profileAuthorizationDenied(current.profile) && !current.getSnapshot().opening;
  }, []);
  const attachmentStillOwned = useCallback(owner => owner === openRef.current.key, []);
  const noteDetachedFiles = useCallback(() => {
    openRef.current.note('Attachments from the previous chat were detached. Reattach them there if needed.');
  }, []);
  // Until Hermes has confirmed the chat, its saved copy is read-only.
  const historyPreview = useMemo(() => (opening && state.messages.length ? {
    messages: state.messages, tools: state.tools, delegations: state.delegations, title: snapshot.title,
    source: 'disk', runtime, profile, storedSessionId: snapshot.id,
  } : null), [opening, state, snapshot.title, snapshot.id, runtime, profile]);

  return {
    state, historyPreview, viewKey: chat.key, runtime, profile, nativeActivity, scopeDenied, unverifiedOwner: scopeDenied, bootstrapError,
    selectedSessionId: opening ? snapshot.id : null, sessionSwitching: opening, restoringChat: snapshot.restoring,
    selectionRetry: snapshot.problem ? snapshot.id : null, sendBlocked,
    attachmentOwner: chat.key, attachmentIsCurrent, attachmentStillOwned, noteDetachedFiles,
    draft, updateDraft, commandNotice: snapshot.notice, commandCatalog,
    sendMessage, queueMessage, steerMessage, sendLiveTurn, stop, rewindMessage, canRewrite: runtime.historyRewrite === true,
    busySubmitting: snapshot.doing === 'busy', rewinding: snapshot.doing === 'rewind',
    respondApproval: useCallback(choice => answerApproval(chat, choice), [chat]),
    respondClarify: useCallback((answer, questionId) => answerClarify(chat, answer, questionId), [chat]),
    respondSecret: useCallback((kind, value) => answerSecret(chat, kind, value), [chat]),
    createSession, resumeSession, selectSession, selectProfile, renameSession, removeSession,
    sessions: sessionsApi.sessions, sessionsLoading: sessionsApi.sessionsLoading, sessionsError: sessionsApi.sessionsError,
    pinnedIds: sessionsApi.pinnedIds, togglePin: sessionsApi.togglePin, searching: sessionsApi.searching,
    query: sessionsApi.query, setQuery: sessionsApi.setQuery, refreshSessions,
    profiles: profilesApi.profiles, profilesLoading: profilesApi.loading,
    sidebarRuntime: runtimeFor, sidebarCacheStore: getLocalStore, onSessionDeleted, getDeletionGeneration,
    pendingModel, models: modelsApi.models, currentModel: modelsApi.currentModel, currentTier: modelsApi.currentTier,
    currentProvider: modelsApi.currentProvider, modelConfirmation: modelsApi.confirmation, respondToModelSwitch: modelsApi.respondToSwitch,
    modelNotice: modelsApi.notice, modelQueued: modelsApi.queued, modelsLoading: modelsApi.loading, modelSwitching: modelsApi.switching,
    switchModel: modelsApi.switchModel,
    draftReasoning, setReasoning, reasoningChanging: snapshot.doing === 'reasoning',
    reasoningError: reasoningError?.key === chat.key ? reasoningError.message : '',
  };
}
