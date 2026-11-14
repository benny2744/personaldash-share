/**
 * lib/meetings/calendarMatch.js — meeting-note ↔ calendar-occurrence matching.
 *
 * Deterministic scoring ONLY: same-day candidates ranked by attendee overlap
 * (resolved against the participant directory) and topic↔summary similarity.
 * This module never auto-links — the UI shows ranked candidates and the user
 * picks explicitly (the choice persists via PATCH /api/meetings/[id]).
 *
 * Day bounds are the container's local calendar (TZ=Asia/Shanghai in prod),
 * which matches how `meetingDate` (a plain calendar date) and
 * `parseEventRange`/`listExpandedEvents` interpret days.
 */

import { toDateStr } from '../dates.js';
import { listExpandedEvents } from '../caldav/events.js';
import { buildParticipantDirectory, associateDisplayName } from '../meetingPipeline/participantIndex.js';

/** Cap on attendee-overlap points (2 per matched attendee). */
const MAX_ATTENDEE_POINTS = 6;

/**
 * The comparison topic for a meeting: the last ` - ` segment of the note
 * title (`YYYY-MM-DD - Type - Topic`), falling back to the whole title.
 */
export function topicFromTitle(title) {
  const text = String(title || '').trim();
  if (!text) return '';
  const parts = text.split(' - ');
  return parts.length >= 3 ? parts[parts.length - 1].trim() : text;
}

function normTokens(text) {
  return String(text || '')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

/** Score topic↔summary similarity: 0–3 points. */
export function titleSimilarity(topic, summary) {
  const t = String(topic || '').trim();
  const s = String(summary || '').trim();
  if (!t || !s) return 0;
  const tLower = t.toLowerCase();
  const sLower = s.toLowerCase();
  if (tLower === sLower) return 3;
  // CJK topics have no whitespace tokens — substring containment is the
  // meaningful comparison there.
  if (tLower.includes(sLower) || sLower.includes(tLower)) return 3;

  const tTokens = normTokens(t);
  const sTokens = new Set(normTokens(s));
  if (!tTokens.length || !sTokens.size) return 0;
  const overlap = tTokens.filter((token) => sTokens.has(token)).length;
  const ratio = overlap / tTokens.length;
  return ratio >= 0.5 ? 3 : ratio >= 1 / 3 ? 2 : 0;
}

/**
 * Resolve calendar participants ({name, email}) to canonical People-note
 * names via the participant directory. Unknown names resolve to null and
 * never participate in scoring.
 * @returns {Set<string>} canonical names
 */
export function resolveEventPeople(participants, directory) {
  const resolved = new Set();
  for (const participant of Array.isArray(participants) ? participants : []) {
    const name = participant?.name || participant?.email || '';
    if (!name) continue;
    const canonical = associateDisplayName(name, directory);
    if (canonical) resolved.add(canonical);
  }
  return resolved;
}

/**
 * Score one occurrence against a meeting.
 * @param {object} occurrence - { summary, organizer, attendees } (from
 *   listExpandedEvents).
 * @param {object} meeting - { title, attendees } (canonical People names).
 * @param {Set<string>} eventPeople - canonical names on the event side.
 * @returns {{ score: number, reasons: string[], attendeeMatches: string[] }}
 */
export function scoreCalendarCandidate(occurrence, meeting, eventPeople) {
  const reasons = [];
  const attendeeMatches = [];

  for (const attendee of meeting.attendees || []) {
    if (eventPeople.has(attendee)) attendeeMatches.push(attendee);
  }
  const attendeePoints = Math.min(
    attendeeMatches.length * 2,
    MAX_ATTENDEE_POINTS,
  );
  if (attendeeMatches.length) {
    reasons.push(
      `${attendeeMatches.length} attendee${attendeeMatches.length === 1 ? '' : 's'} match: ${attendeeMatches.join(', ')}`,
    );
  }

  const titlePoints = titleSimilarity(
    topicFromTitle(meeting.title),
    occurrence.summary,
  );
  if (titlePoints >= 2) reasons.push('title similar to event');

  return {
    score: attendeePoints + titlePoints,
    reasons,
    attendeeMatches,
  };
}

/**
 * Rank same-day occurrences for a meeting. Scored candidates come first;
 * zero-score events are kept after them (same-day context is already a
 * useful filter, and the user still picks explicitly — nothing auto-links).
 * @param {Array<object>} events - occurrences from listExpandedEvents.
 * @param {object} meeting - { title, attendees }.
 * @param {object} directory - participant directory (buildParticipantDirectory).
 */
export function rankCalendarCandidates(events, meeting, directory) {
  const ranked = [];
  for (const occurrence of events) {
    const participants = [occurrence.organizer, ...(occurrence.attendees || [])]
      .filter(Boolean);
    const eventPeople = resolveEventPeople(participants, directory);
    const { score, reasons, attendeeMatches } = scoreCalendarCandidate(
      occurrence,
      meeting,
      eventPeople,
    );
    ranked.push({
      score,
      reasons,
      attendeeMatches,
      event: occurrence,
    });
  }
  ranked.sort(
    (a, b) =>
      b.score - a.score ||
      new Date(a.event.startAt) - new Date(b.event.startAt) ||
      String(a.event.summary).localeCompare(String(b.event.summary)),
  );
  return ranked;
}

/**
 * Server helper: ranked calendar candidates for one meeting row (its
 * meetingDate day only). Returns [] when the meeting has no date.
 */
export async function suggestCalendarEvents(meeting) {
  if (!meeting?.meetingDate) return [];
  const day = toDateStr(new Date(meeting.meetingDate));
  if (!day) return [];
  const [{ events }, directory] = await Promise.all([
    listExpandedEvents(day, day),
    buildParticipantDirectory(),
  ]);
  const ranked = rankCalendarCandidates(events, meeting, directory.people);
  return ranked.map(({ event, ...rest }) => ({ ...event, ...rest }));
}
