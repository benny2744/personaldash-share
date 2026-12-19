import { parseChatInput } from './commandStatus.js';

// Fail closed when the caller cannot establish every input-context gate.
export function eligibleBusyInput({ state, context, text, switching, modelSwitching, locked } = {}) {
  if (!state || !context || state.running !== true || state.connectionState !== 'open' ||
      !state.liveSessionId || state.switching || switching || modelSwitching || locked ||
      state.pendingPrompt || state.approval || state.clarify || state.sudo || state.secret ||
      context.files !== 0 || context.processing !== 0 || context.recording !== false ||
      context.liveVoiceActive !== false || context.disabled !== false || context.offline !== false ||
      context.pasteBlocked !== false ||
      typeof text !== 'string') return { ok: false };
  const parsed = parseChatInput(text);
  return parsed.kind === 'message' && parsed.text ? { ok: true, text: parsed.text } : { ok: false };
}

const uncertain = 'Outcome unknown. Check the chat before sending again.';
export function classifyBusyResult(action, result) {
  const status = result?.status;
  if ((action === 'queue' && (status === 'queued' || status === 'streaming')) ||
      (action === 'steer' && status === 'queued'))
    return { kind: 'accepted', status, notice: action === 'steer' ? 'Steer accepted' : status === 'queued' ? 'Accepted for a later turn' : 'Previous turn ended; this turn started' };
  if ((action === 'queue' || action === 'steer') && status === 'rejected')
    return { kind: 'rejected', notice: 'Request rejected; draft preserved.' };
  return { kind: 'unknown', notice: uncertain };
}

export function classifyBusyError(error) {
  if ([4002, 4010, -32601, -32602].includes(error?.code))
    return { kind: 'rejected', notice: 'Request rejected; draft preserved.' };
  return { kind: 'unknown', notice: uncertain };
}

// The UI uses this helper; it never retries or replays input.
export async function runBusyInput({ action, state, context, text, switching, modelSwitching,
  runtime, profile, profileGen, sessionGen, draftRevision, originDraft, storedId,
  lock, scope, owned, consume, consumeDetached, waitForRebind, notice, setSubmitting } = {}) {
  if (!lock || !scope || typeof owned !== 'function' || !['queue', 'steer'].includes(action)) return { kind: 'blocked' };
  const eligible = eligibleBusyInput({ state, context, text, switching, modelSwitching, locked: lock.current });
  if (!eligible.ok || !owned()) return { kind: 'blocked' };
  const token = {};
  lock.current = token;
  const liveId = state.liveSessionId;
  const prior = scope.current;
  const sameOwner = prior && prior.liveId === liveId && prior.profile === profile &&
    prior.runtime === runtime && prior.profileGen === profileGen && prior.sessionGen === sessionGen &&
    (prior.storedId === null || prior.storedId === storedId);
  const stamp = { liveId, profile, runtime, profileGen, sessionGen, draftRevision, originDraft, storedId,
    trackLaterTurns: Boolean(sameOwner && prior.trackLaterTurns) };
  scope.current = stamp;
  let outcome;
  try {
    if (!owned()) return { kind: 'blocked' };
    if (typeof setSubmitting === 'function') {
      try { setSubmitting(true); } catch { return { kind: 'blocked' }; }
    }
    try {
      const result = action === 'queue'
        ? await runtime.prompt.submit(liveId, eligible.text, { queued: true, profile })
        : await runtime.sessions.steer(liveId, eligible.text);
      outcome = classifyBusyResult(action, result);
    } catch (error) {
      outcome = classifyBusyError(error);
    }
    if (waitForRebind) await waitForRebind();
    if (owned() && scope.current === stamp && action === 'queue' && outcome.kind !== 'rejected') stamp.trackLaterTurns = true;
    const consumeResult = owned() ? consume : consumeDetached;
    if (outcome.kind !== 'rejected' && typeof consumeResult === 'function') {
      try { consumeResult(); } catch (error) { outcome = { ...outcome, localError: error, notice: 'Accepted, but the local draft could not be cleared. Check the chat before sending again.' }; }
    }
    if (owned()) {
      // Local callback failures must never turn an acknowledged RPC into a refusal.
      try { if (owned() && typeof notice === 'function') notice(outcome.notice); }
      catch (error) { outcome = { ...outcome, localError: outcome.localError || error }; }
    }
    return outcome;
  } finally {
    if (lock.current === token) {
      lock.current = false;
      if (owned() && typeof setSubmitting === 'function') {
        try { setSubmitting(false); } catch { /* No RPC replay for local UI failures. */ }
      }
    }
  }
}

// Identity comparison prevents stale completions from clearing a newer stamp.
export function busyPendingForView(pending, view) {
  return !!pending && !view.switching && pending.runtime === view.runtime &&
    pending.profile === view.profile && pending.profileGen === view.profileGen &&
    pending.sessionGen === view.sessionGen && pending.liveId === view.liveId;
}
export function releaseBusyPending(pending, stamp) {
  return pending === stamp ? null : pending;
}
