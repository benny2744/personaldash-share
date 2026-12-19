'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { normalizeModelOptions } from '@/lib/hermes/modelOptions';
import { buildTierCatalog } from '@/lib/hermes/tierModels';
import { requestModelSwitch } from '@/lib/hermes/modelSwitch';
import { fetchLlmTiers } from '@/lib/hermes/api';

export function useHermesModels({
  runtime,
  currentModel,
  currentProvider,
  sessionId,
  ready,
  generation,
  getGeneration,
  pendingModel,
  setPendingModel,
  onApplied,
}) {
  const [catalogs, setCatalogs] = useState(() => new Map());
  const [tiers, setTiers] = useState(null);
  const [operation, setOperation] = useState(null);
  const [queued, setQueued] = useState(null);
  const [notice, setNotice] = useState(null);
  const requestRef = useRef(null);
  const queueRef = useRef(null);

  const clearQueue = useCallback(() => {
    queueRef.current = null;
    setQueued(null);
  }, []);

  useEffect(() => {
    const request = requestRef.current;
    if (request && (!ready || request.generation !== generation || request.runtime !== runtime)) {
      requestRef.current = null;
      request.respond?.(false);
      setOperation(null);
    }
    const pick = queueRef.current;
    if (pick && (!ready || pick.generation !== generation || pick.runtime !== runtime)) clearQueue();
  }, [clearQueue, generation, ready, runtime]);

  useEffect(() => () => {
    const request = requestRef.current;
    requestRef.current = null;
    request?.respond?.(false);
  }, []);

  useEffect(() => {
    let alive = true;
    fetchLlmTiers().then(rows => { if (alive) setTiers(rows); })
      .catch(() => { if (alive) setTiers([]); });
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    if (!ready || runtime.connectionState !== 'open' || catalogs.get(runtime)?.ok) return;
    let alive = true;
    setCatalogs(previous => new Map(previous).set(runtime, { ok: false, pending: true, result: null }));
    runtime.models.options().then(result => {
      if (alive) setCatalogs(previous => new Map(previous).set(runtime, { ok: true, result }));
    }).catch(() => {
      if (alive) setCatalogs(previous => new Map(previous).set(runtime, { ok: false, result: null }));
    });
    return () => { alive = false; };
    // Retry failures on the next connection, not immediately after settlement.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, runtime]);

  const catalog = catalogs.get(runtime);
  const models = useMemo(() => buildTierCatalog(tiers || [],
    normalizeModelOptions(catalog?.result || null)), [catalog, tiers]);
  const tierModels = models.groups.find(group => group.slug === 'tier')?.models;

  const switchModel = useCallback((model, options = {}) => {
    const liveId = options.sessionId ?? sessionId;
    const owner = getGeneration();
    if (!model?.id) return Promise.resolve({ status: 'failed', message: 'Choose a model first.' });
    if (!liveId) {
      // Use the requested provider first and retain the tier's ordered fallback list.
      setPendingModel({ ...model, providers: [model.provider, ...(model.providers || [])].filter(Boolean) });
      return Promise.resolve({ status: 'pending' });
    }
    if (requestRef.current?.generation === owner || queueRef.current?.generation === owner) {
      return Promise.resolve({ status: 'failed', message: 'A model switch is already in progress.' });
    }
    const request = { generation: owner, runtime, sessionId: liveId, respond: null, promise: null };
    requestRef.current?.respond?.(false);
    requestRef.current = request;
    const current = () => requestRef.current === request && getGeneration() === owner && runtime.connectionState === 'open';
    const announce = (message) => setNotice({ generation: owner, message });
    setNotice(null);
    setOperation({ generation: owner });
    request.promise = (async () => {
      try {
        const result = await requestModelSwitch({
          runtime, sessionId: liveId, model, current, reasoningEffort: options.reasoningEffort,
          confirm: (message) => new Promise(resolve => {
            request.respond = resolve;
            setOperation({ generation: owner, confirmation: { model: model.id, message } });
          }),
        });
        if (!current()) return { status: 'cancelled' };
        if (result.status === 'cancelled') {
          announce('Kept the current model.');
        } else if (result.status === 'queued') {
          const previous = { model: currentModel, provider: currentProvider };
          const pick = { generation: owner, runtime, sessionId: liveId, model: result.model, previous, started: false };
          queueRef.current = pick;
          setQueued(pick);
        } else {
          clearQueue();
          if (result.status === 'applied') onApplied(liveId, result.model, result.provider);
          if (result.warning) announce(result.warning);
        }
        return result;
      } catch (error) {
        if (!current()) return { status: 'cancelled' };
        const message = error?.message || 'Model switch failed.';
        announce(message);
        return { status: 'failed', message };
      } finally {
        if (requestRef.current === request) {
          requestRef.current = null;
          setOperation(null);
        }
      }
    })();
    return request.promise;
  }, [clearQueue, currentModel, currentProvider, getGeneration, onApplied, runtime, sessionId, setPendingModel]);

  const respondToSwitch = useCallback((accepted) => {
    const request = requestRef.current;
    if (!request?.respond) return;
    const respond = request.respond;
    request.respond = null;
    setOperation({ generation: request.generation });
    respond(accepted && request.generation === getGeneration() && request.runtime.connectionState === 'open');
  }, [getGeneration]);

  const settlePendingSwitch = useCallback(async () => {
    const request = requestRef.current;
    if (!request || request.generation !== getGeneration()) return;
    const result = await request.promise;
    if (result.status === 'failed' || result.status === 'cancelled') {
      throw new Error(result.message || 'Model switch cancelled. Your message is still in the draft.');
    }
  }, [getGeneration]);

  const handleModelEvent = useCallback((event) => {
    const pick = queueRef.current;
    if (!pick || pick.generation !== getGeneration() || pick.sessionId !== event?.session_id) return;
    if (event.type === 'notification.show' && (event.payload?.key || event.payload?.id) === 'model_switch.dropped') {
      clearQueue();
      setNotice({ generation: pick.generation, message: event.payload.text || 'Hermes could not apply the queued model.' });
    } else if (event.type === 'message.start') {
      pick.started = true;
    } else if (pick.started && (event.type === 'message.complete' || event.type === 'error')) {
      clearQueue();
    }
  }, [clearQueue, getGeneration]);

  const queuedPick = queued?.generation === generation ? queued : null;
  const active = queuedPick?.previous || { model: currentModel, provider: currentProvider };
  const visibleOperation = ready && operation?.generation === generation ? operation : null;
  return {
    models,
    currentModel: active.model,
    currentProvider: active.provider,
    currentTier: tierModels?.find(model =>
      model.id === active.model && (!active.provider || model.provider === active.provider),
    )?.tier || null,
    pendingModel,
    loading: !catalog || catalog.pending || tiers === null,
    switching: Boolean(visibleOperation),
    queued: Boolean(queuedPick),
    confirmation: visibleOperation?.confirmation,
    notice: (notice?.generation === generation && notice.message) || (queuedPick ? `${queuedPick.model} queued for the next turn.` : ''),
    switchModel,
    respondToSwitch,
    settlePendingSwitch,
    handleModelEvent,
  };
}
