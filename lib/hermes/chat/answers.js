/**
 * Answers to what Hermes asks during a turn. A live request is answered on its
 * own frame; one restored from a snapshot has no frame and uses a call instead.
 */
const offline = (chat, what) => chat.dispatch({ type: 'error', payload: { message: `Gateway disconnected — ${what} not sent` } });
const close = chat => chat.dispatch({ type: 'clear.prompt' });

export async function answerApproval(chat, choice) {
  const { approval } = chat.side;
  if (!chat.liveId) return;
  if (!approval?.srq_id) await chat.runtime.prompt.respondApproval(chat.liveId, choice);
  else if (!chat.runtime.answerServerRequest(approval.srq_id, { choice })) { offline(chat, 'approval'); return; }
  close(chat);
}

/** `kind` is `sudo` or `secret`. */
export async function answerSecret(chat, kind, value) {
  const asked = chat.side[kind];
  if (!chat.liveId || !asked?.request_id) return;
  if (!asked.srq_id) await chat.runtime.prompt.respondSecret(chat.liveId, kind, asked.request_id, value);
  else if (!chat.runtime.answerServerRequest(asked.srq_id, { value })) { offline(chat, 'value'); return; }
  close(chat);
}

/** A batch keeps its card open until the last question is answered. */
export async function answerClarify(chat, answer, questionId) {
  const { clarify } = chat.side;
  if (!chat.liveId || !clarify?.request_id) return undefined;
  const batch = Boolean(clarify.batch && Array.isArray(clarify.questions));
  const questions = batch
    ? clarify.questions.map(question => (question.qid === String(questionId) ? { ...question, answered: true, answer } : question)) : [];
  const answered = () => chat.dispatch({ type: 'clarify.answer', payload: { questionId, answer } });

  if (clarify.srq_id) {
    if (batch) answered();
    if (questions.every(question => question.answered)) {
      const answers = batch ? Object.fromEntries(questions.map(question => [question.qid, question.answer]))
        : { [String(questionId || clarify.request_id)]: answer };
      if (!chat.runtime.answerServerRequest(clarify.srq_id, { answers })) { offline(chat, batch ? 'clarify answers' : 'clarify answer'); return undefined; }
      close(chat);
    }
    return { remaining: [] };
  }

  const result = await chat.runtime.prompt.respondClarify(chat.liveId, clarify.request_id, answer, questionId);
  if (questionId && clarify.batch) {
    answered();
    if (Array.isArray(result?.remaining) ? result.remaining.length : questions.some(question => !question.answered)) return result;
  }
  close(chat);
  return result;
}
