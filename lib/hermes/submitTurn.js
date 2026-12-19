export function isSubmissionEvidence(event, { previousToolIds = new Set() } = {}) {
  const payload = event?.payload || {};
  const toolId = payload.tool_id || payload.toolCallId || payload.tool_call_id;
  if (event?.type?.startsWith('tool.') && toolId && previousToolIds.has(toolId)) return false;
  return ['message.start', 'message.delta', 'message.interim', 'thinking.delta', 'reasoning.delta', 'message.complete', 'tool.start', 'tool.progress', 'tool.complete'].includes(event?.type);
}

export async function submitTurn({ dispatch, id, text, attachments, submit, imageSubmission = false, hasEvidence = () => false }) {
  dispatch({ type: 'user.message', payload: { id, text, attachments } });
  try {
    await submit();
  } catch (error) {
    if (!hasEvidence() && (error?.definiteRejection || ([-32601, -32602, 4002, 4010].includes(error?.code) || (imageSubmission && [4009, 4121, 5027, 4017, 4018].includes(error?.code))))) {
      dispatch({ type: 'user.refused', payload: { id } });
      throw error;
    }
    dispatch({ type: 'user.uncertain', payload: { id } });
    const unknown = new Error('Submission outcome is unknown. Check the conversation before sending again.');
    unknown.code = 'HERMES_SUBMISSION_UNKNOWN';
    throw unknown;
  }
}

export async function finishAcknowledgedTurn({ clearDraft, refreshSessions }) {
  try { clearDraft(); } catch { /* draft cleanup is best effort */ }
  try { await refreshSessions(); } catch { /* sidebar can refresh later */ }
}
