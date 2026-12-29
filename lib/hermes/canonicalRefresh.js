// REST rows belong to the logical envelope owner, not necessarily each row's
// session (compression may include ancestor rows).
export function validateTranscriptIdentity(response, sessionId, profile = '', servingProfile = null) {
  if (response?.session_id !== sessionId || typeof response?.profile !== 'string' ||
      !response.profile.trim() || (profile && response.profile !== profile) ||
      (servingProfile && response.profile !== servingProfile)) {
    const error = new Error('Transcript identity could not be verified.');
    error.code = 'HERMES_TRANSCRIPT_IDENTITY';
    throw error;
  }
  return response.profile;
}

// A short oldest-first page proves the end under the dashboard REST contract.
export async function fetchCanonicalRestSnapshot({
  storedSessionId, profile, fetchMessages, isCurrent, onAuthorizationFailure,
  limit = 500, maxPages = 100, maxRows = 50000,
}) {
  const fail = status => ({ status, complete: false });
  const current = () => {
    try { return isCurrent() === true; } catch { return false; }
  };
  if (typeof isCurrent !== 'function' || !current()) return fail('stale');
  if (typeof storedSessionId !== 'string' || !storedSessionId.trim() ||
      typeof profile !== 'string' || typeof fetchMessages !== 'function' ||
      limit !== 500 || !Number.isSafeInteger(maxPages) || maxPages <= 0 ||
      !Number.isSafeInteger(maxRows) || maxRows <= 0) return fail('invalid');

  const messages = [];
  let owner = profile || null;
  let lastId = 0;
  for (let index = 0; index < maxPages; index++) {
    if (!current()) return fail('stale');
    const offset = index * limit;
    if (!Number.isSafeInteger(offset)) return fail('incomplete');
    let response;
    try {
      response = await fetchMessages(storedSessionId, { limit, offset, profile });
    } catch (error) {
      if (current() && /^(401|403):/.test(String(error?.message || ''))) onAuthorizationFailure?.(profile);
      return fail(current() ? 'error' : 'stale');
    }
    if (!current()) return fail('stale');
    const pagination = response?.pagination;
    const page = response?.messages;
    try { owner = validateTranscriptIdentity(response, storedSessionId, profile, owner); }
    catch { return fail('incomplete'); }
    if (!Array.isArray(page) || page.length > limit ||
        pagination?.limit !== limit || pagination?.offset !== offset ||
        pagination?.order !== 'oldest' || pagination?.returned !== page.length ||
        messages.length + page.length > maxRows) return fail('incomplete');
    owner = response.profile;
    for (const row of page) {
      if (!row || typeof row !== 'object' || Array.isArray(row) ||
          !Number.isSafeInteger(row.id) || row.id <= lastId ||
          typeof row.role !== 'string' || !row.role.trim() ||
          !Object.hasOwn(row, 'content')) return fail('incomplete');
      lastId = row.id;
      messages.push(row);
    }
    if (page.length < limit) {
      if (!current()) return fail('stale');
      return { status: 'complete', complete: true, messages, storedSessionId, profile: owner };
    }
    if (messages.length >= maxRows) return fail(current() ? 'incomplete' : 'stale');
  }
  return fail(current() ? 'incomplete' : 'stale');
}


// Scope fields: runtime, profile, profileGen, sessionGen, liveSessionId,
// storedSessionId; the current view additionally carries switching.
export function canonicalScopeMatches(scope, view) {
  return Boolean(scope && view && scope.runtime && scope.liveSessionId && scope.storedSessionId &&
    !view.switching && scope.runtime === view.runtime && scope.profile === view.profile &&
    scope.profileGen === view.profileGen && scope.sessionGen === view.sessionGen &&
    scope.liveSessionId === view.liveSessionId && scope.storedSessionId === view.storedSessionId);
}

/**
 * Select a persisted assistant result only after the exact newly submitted user
 * message. Numeric row IDs and a complete snapshot are verified by the caller.
 */
export function findCanonicalVoiceReply(messages, baselineId, prompt) {
  const newer = messages.filter((message) => message.id > baselineId);
  const userIndex = newer.findIndex((message) =>
    message.role === 'user' && typeof message.content === 'string' &&
    message.content.trim() === prompt,
  );
  if (userIndex < 0) return null;
  const turn = newer.slice(userIndex + 1);
  if (turn.some((message) => message.role === 'user')) return null;
  const reply = [...turn].reverse().find((message) =>
    message.role === 'assistant' && typeof message.content === 'string' &&
    message.content.trim() && (!Array.isArray(message.tool_calls) || !message.tool_calls.length),
  );
  return reply || null;
}

/** Track the optimistic prompt by its client-generated message ID. */
export function voiceTurnOwnership(messages, messageId) {
  const index = messages.findIndex((message) => message.id === messageId && message.role === 'user');
  if (index < 0) return 'missing';
  return messages.slice(index + 1).some((message) => message.role === 'user')
    ? 'superseded'
    : 'current';
}
