// Acknowledgement may consume only the exact draft that initiated this send.
export function consumeOriginDraft({ key, snapshot, revision, currentRevision, current, load, save }) {
  if (!current || revision !== currentRevision || load(key) !== snapshot) return false;
  save(key, '');
  return true;
}

export const SUPERSEDED_SUBMISSION = 'HERMES_SUBMISSION_SUPERSEDED';

export function supersededSubmissionError() {
  const error = new Error('Session changed; submission is no longer owned by this view.');
  error.code = SUPERSEDED_SUBMISSION;
  return error;
}

export function restoreSubmissionFiles(error, pending, current) {
  if (error?.code === SUPERSEDED_SUBMISSION) return { files: current, message: '' };
  return { files: [...pending, ...current], message: error?.message || 'Submission failed.' };
}
