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
