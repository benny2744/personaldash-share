// The view owns a pending submission only while all three boundaries match.
export function submissionIsCurrent({ profileGeneration, sessionGeneration, attachmentOwner, profileRef, sessionRef, attachmentRef }) {
  return profileGeneration === profileRef.current && sessionGeneration === sessionRef.current && attachmentOwner === attachmentRef.current;
}

// Acknowledgement may consume only the exact draft that initiated this send.
export function consumeOriginDraft({ key, snapshot, revision, currentRevision, current, load, save }) {
  if (!current || revision !== currentRevision) return false;
  try {
    if (load(key) !== snapshot) return false;
    save(key, '');
    return true;
  } catch { return false; }
}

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

// Each view has its own in-memory draft and revision, even after navigation.
export function createDraftMemory({ load, save }) {
  const entries = new Map();
  const identity = (profile, key) => JSON.stringify([profile, key]);
  function read(profile, key) {
    const id = identity(profile, key);
    if (!entries.has(id)) {
      let value = '';
      try { value = load(key, profile); } catch { /* Storage is optional. */ }
      entries.set(id, { value, revision: 0 });
    }
    return entries.get(id).value;
  }
  function write(profile, key, value, persist = true) {
    read(profile, key);
    const id = identity(profile, key);
    entries.set(id, { value, revision: entries.get(id).revision + 1 });
    if (persist) { try { save(key, value, profile); } catch { /* Keep the in-memory value. */ } }
  }
  function capture(profile, key) {
    read(profile, key);
    return { profile, key, ...entries.get(identity(profile, key)) };
  }
  function consume(stamp, persist = true) {
    const current = entries.get(identity(stamp.profile, stamp.key));
    if (!current || current.revision !== stamp.revision || current.value !== stamp.value) return false;
    write(stamp.profile, stamp.key, '', persist);
    return true;
  }
  return { read, write, capture, consume };
}
