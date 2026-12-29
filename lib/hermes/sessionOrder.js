/**
 * lib/hermes/sessionOrder.js — Pure helpers for pin-aware session ordering.
 *
 * Pins partition the session list: pinned sessions float to the top (ordered
 * by pin time, oldest first), everything else keeps its server-side recency
 * order. Unknown/deleted pin ids are ignored so stale pins never resurrect
 * rows.
 */

import { epochToMs } from './time.js';

export function orderSessionsByPin(sessions, pinnedIds) {
  const list = Array.isArray(sessions) ? sessions : [];
  if (!Array.isArray(pinnedIds) || pinnedIds.length === 0) return list;

  const rank = new Map();
  pinnedIds.forEach((id, index) => {
    if (typeof id === 'string' && id && !rank.has(id)) rank.set(id, index);
  });
  if (rank.size === 0) return list;

  const pinned = [];
  const rest = [];
  for (const session of list) {
    const id = session?.id || session?.session_id;
    if (id && rank.has(id)) pinned.push(session);
    else rest.push(session);
  }
  pinned.sort(
    (a, b) =>
      rank.get(a.id || a.session_id) - rank.get(b.id || b.session_id),
  );
  return [...pinned, ...rest];
}

/**
 * Group already-normalized session rows without changing the order supplied
 * by the server, except for the explicit pin ordering. Status is supplied by
 * the caller, so stale session metadata cannot be mistaken for live work.
 */
export function groupSessions(
  rows,
  { pinnedIds = [], searching = false, now = Date.now() } = {},
) {
  const seen = new Set();
  const unique = (Array.isArray(rows) ? rows : []).filter((row) => {
    if (!row || typeof row.id !== 'string' || !row.id || seen.has(row.id)) {
      return false;
    }
    seen.add(row.id);
    return true;
  });
  if (searching) {
    return unique.length ? [{ label: 'Search results', rows: unique }] : [];
  }

  const pinOrder = Array.isArray(pinnedIds) ? pinnedIds : [];
  const pinSet = new Set(pinOrder.filter((id) => typeof id === 'string' && id));
  const labels = ['Pinned', 'Today', 'Yesterday', 'Previous 7 days', 'Older'];
  const active = [];
  const buckets = new Map(labels.map((label) => [label, []]));

  // Local calendar boundaries correctly account for daylight-saving changes.
  const clock = new Date(now);
  const today = new Date(clock.getFullYear(), clock.getMonth(), clock.getDate());
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  const week = new Date(today);
  week.setDate(today.getDate() - 7);

  for (const row of unique) {
    let label;
    if (pinSet.has(row.id)) label = 'Pinned';
    else if (['working', 'attention'].includes(row.status?.tone)) {
      active.push(row);
      continue;
    }
    else {
      const time =
        epochToMs(row.session?.last_active) ??
        epochToMs(row.session?.started_at);
      if (time != null && time >= today.getTime()) label = 'Today';
      else if (time != null && time >= yesterday.getTime()) label = 'Yesterday';
      else if (time != null && time >= week.getTime()) label = 'Previous 7 days';
      else label = 'Older';
    }
    buckets.get(label).push(row);
  }
  buckets.set('Pinned', orderSessionsByPin(buckets.get('Pinned'), pinOrder));
  buckets.set('Today', [...active, ...buckets.get('Today')]);
  return labels
    .filter((label) => buckets.get(label).length)
    .map((label) => ({ label, rows: buckets.get(label) }));
}
