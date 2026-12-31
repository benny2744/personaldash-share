export const SUPERSEDED_SUBMISSION = 'HERMES_SUBMISSION_SUPERSEDED';

export function supersededSubmissionError() {
  const error = new Error('Session changed; submission is no longer owned by this view.');
  error.code = SUPERSEDED_SUBMISSION;
  return error;
}

export function restoreSubmissionFiles(error, pending, current) {
  if (error?.code === SUPERSEDED_SUBMISSION || error?.code === 'HERMES_SUBMISSION_UNKNOWN') return { files: current, message: '' };
  return { files: [...pending, ...current], message: error?.message || 'Submission failed.' };
}

// A paste error created while a submission is pending belongs to the new draft.
export function submissionFileError(currentError, submissionError) {
  return currentError || submissionError;
}
