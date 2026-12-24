// Background transcript prefetch for the Hermes chat workspace.
//
// After the session list refreshes, the most recent sessions are warmed into
// the IndexedDB transcript cache so opening them renders instantly from the
// local-first path. Selection is a pure, unit-tested decision (top-N recent,
// skip the active session, skip transcripts the reconcile engine would treat
// as fresh); the network write reuses the exact writeTranscript/cursor
// contract resumeSession uses, so prefetched rows are indistinguishable from
// authoritative opens and self-heal through the normal reconcile on mismatch.

import { decideTranscriptSync, writeTranscript } from '../cache/hermesCache';
import { validateTranscriptIdentity } from './canonicalRefresh';
import { buildTranscriptCursor } from './transcriptSync';
import { normalizeHistoryMessages } from './chatReducer';

export const PREFETCH_SESSION_LIMIT = 5;

export function projectPreviewExchange(rows) {
  const normalized = normalizeHistoryMessages(rows);
  const answer = normalized.findLastIndex(row => row.role === 'assistant' &&
    !row.tool_calls?.length && typeof row.content === 'string' && row.content.trim());
  if (answer < 0) return [];
  const question = normalized.slice(0, answer).findLastIndex(row => row.role === 'user');
  return [question < 0 ? null : normalized[question], normalized[answer]].filter(Boolean)
    .map(({ id, role, content }) => ({ id, role, content: content.length > 20000 ? `${content.slice(0, 20000)}…` : content }));
}

export async function fetchPreviewExchange({ sessionId, profile, signal, fetchMessages, isCurrent }) {
  let rows = [];
  let servingProfile = null;
  let cursor;
  for (let page = 0; page < 4; page++) {
    if (!isCurrent()) return [];
    const response = await fetchMessages(sessionId, { signal,
      ...(page ? (cursor != null ? { beforeCursor: cursor } : { offset: page * 32 }) : {}) });
    if (!isCurrent()) return [];
    servingProfile = validateTranscriptIdentity(response, sessionId, profile, servingProfile);
    if (!Array.isArray(response.messages) || response.messages.length > 32 || response.messages.some(row =>
      !row || !Number.isSafeInteger(row.id) || row.id <= 0 || typeof row.role !== 'string' || !Object.hasOwn(row, 'content'))) return [];
    rows = [...response.messages, ...rows];
    const snapshot = projectPreviewExchange(rows);
    const next = response.pagination?.next_cursor;
    const ended = next === null || (next === undefined && response.messages.length < 32);
    if (snapshot.length && (snapshot[0].role === 'user' || ended || page === 3)) return snapshot;
    if (ended) return [];
    if (next != null && (typeof next !== 'string' || !next || next === cursor)) return [];
    cursor = next;
  }
  return [];
}
export const PREFETCH_DELAY_MS = 1500;

/** List rows carry `id`; RPC shapes sometimes use `session_id`. */
export function sessionIdFromRow(row) {
  if (typeof row === 'string') return row;
  return row?.session_id || row?.id || null;
}

/**
 * Pick the sessions worth prefetching, most recent first.
 * Non-search list rows only; the active session is excluded so the prefetch
 * can never race the open path's aliased write for the same transcript.
 */
export function selectPrefetchTargets(
  sessions,
  { limit = PREFETCH_SESSION_LIMIT, excludeIds = [] } = {},
) {
  const excluded = new Set(excludeIds.filter(Boolean));
  const picked = [];
  const seen = new Set();
  for (const row of Array.isArray(sessions) ? sessions : []) {
    const id = sessionIdFromRow(row);
    if (!id || excluded.has(id) || seen.has(id)) continue;
    seen.add(id);
    picked.push(row);
    if (picked.length >= limit) break;
  }
  return picked;
}

/**
 * Reuse the exact decision resumeSession's reconcile will make on open:
 * anything other than 'skip' is worth warming. A missing session row (list
 * rows without message metadata) degrades to 'replace' — an extra background
 * fetch at worst.
 */
export function transcriptNeedsPrefetch(cached, sessionRow) {
  return decideTranscriptSync(cached, sessionRow || null) !== 'skip';
}

/**
 * Fetch and cache one transcript. Throws on network failure — the runner is
 * best-effort and treats any error as "skip this session".
 */
export async function prefetchTranscript({
  sessionId,
  sessionRow,
  cached,
  fetchMessages,
  store,
  profile = '',
  isCurrent = () => true,
  onWrite,
  onSnapshot,
}) {
  if (!isCurrent()) return { sessionId, mode: 'stale' };
  const history = await fetchMessages(sessionId, {});
  if (!isCurrent()) return { sessionId, mode: 'stale' };
  const servingProfile = validateTranscriptIdentity(history, sessionId, profile);
  const messages = history?.messages || [];
  if (!messages.length) return { sessionId, mode: 'empty' };
  const cursor = buildTranscriptCursor(messages, sessionRow);
  if (!isCurrent()) return { sessionId, mode: 'stale' };
  const write = writeTranscript(
    store,
    sessionId,
    {
      messages,
      title: sessionRow?.title || cached?.title || '',
      canonicalCount: cursor.canonicalCount,
      messageCount: cursor.messageCount,
      lastMessageId: cursor.lastMessageId,
      lastActivityAt: cursor.lastActivityAt,
    },
    { profile },
  );
  onWrite?.(write);
  await write;
  if (!isCurrent()) return { sessionId, mode: 'stale' };
  if (profile && servingProfile === profile && messages.every(row => row &&
      Number.isSafeInteger(row.id) && row.id > 0 && typeof row.role === 'string' &&
      Object.hasOwn(row, 'content'))) {
    onSnapshot?.(messages, sessionRow?.title || cached?.title || '');
  }
  return { sessionId, mode: 'prefetched', count: messages.length };
}
