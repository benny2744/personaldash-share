import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://stub';
process.env.VAULT_PATH = process.env.VAULT_PATH || '/tmp/vault';

const {
  topicFromTitle,
  titleSimilarity,
  resolveEventPeople,
  scoreCalendarCandidate,
  rankCalendarCandidates,
} = await import('./calendarMatch.js');

const DIRECTORY = [
  { kind: 'person', name: 'Alex', aliases: ['mentor'], dingtalkNames: ['Alex 周远航'] },
  { kind: 'person', name: '林晚风 Leo Lin', aliases: ['Leo', 'Lin Wanfeng'], dingtalkNames: ['林晚风 Leo Lin'] },
  { kind: 'person', name: '苏望山', aliases: ['Daniel', 'Su Wangshan'], dingtalkNames: ['苏望山 Daniel Su'] },
];

describe('topicFromTitle', () => {
  it('takes the last segment of a meeting-note title', () => {
    assert.strictEqual(
      topicFromTitle('2026-10-28 - Program Ops - Q4 Planning'),
      'Q4 Planning',
    );
  });

  it('falls back to the whole title when there are fewer than 3 segments', () => {
    assert.strictEqual(topicFromTitle('Weekly sync'), 'Weekly sync');
    assert.strictEqual(topicFromTitle(''), '');
    assert.strictEqual(topicFromTitle(null), '');
  });
});

describe('titleSimilarity', () => {
  it('scores exact and containment matches at 3', () => {
    assert.strictEqual(titleSimilarity('Q4 Planning', 'Q4 Planning'), 3);
    assert.strictEqual(titleSimilarity('家长会', '高一年级家长会安排'), 3);
  });

  it('scores token overlap ≥50% at 3 and ≥34% at 2', () => {
    assert.strictEqual(titleSimilarity('Q4 planning review', 'planning review meeting'), 3);
    assert.strictEqual(titleSimilarity('Q4 planning review', 'planning kickoff'), 2);
  });

  it('scores weak overlap at 0', () => {
    assert.strictEqual(titleSimilarity('Q4 planning review', 'dentist appointment'), 0);
  });

  it('handles empty inputs', () => {
    assert.strictEqual(titleSimilarity('', 'anything'), 0);
    assert.strictEqual(titleSimilarity('anything', ''), 0);
  });
});

describe('resolveEventPeople', () => {
  it('resolves canonical names, aliases, and DingTalk display names', () => {
    const people = resolveEventPeople(
      [
        { name: 'Alex', email: 'alex@example.com' },
        { name: '林晚风 Leo Lin' },
        { name: '苏望山 Daniel Su' },
        { name: 'mentor' },
      ],
      DIRECTORY,
    );
    assert.ok(people.has('Alex'));
    assert.ok(people.has('林晚风 Leo Lin'));
    assert.ok(people.has('苏望山'));
    assert.strictEqual(people.size, 3);
  });

  it('never invents people for unknown attendees', () => {
    const people = resolveEventPeople(
      [{ name: 'Total Stranger' }, { email: 'ghost@example.com' }, null],
      DIRECTORY,
    );
    assert.strictEqual(people.size, 0);
  });
});

describe('scoreCalendarCandidate', () => {
  const meeting = {
    title: '2026-10-28 - Program Ops - 家长会',
    attendees: ['Alex', '苏望山'],
  };
  const occurrence = {
    summary: '高一年级家长会',
    organizer: { name: 'Alex' },
    attendees: [{ name: '苏望山 Daniel Su' }, { name: 'Stranger' }],
  };

  it('scores attendee overlap (capped) plus title similarity with reasons', () => {
    const eventPeople = new Set(['Alex', '苏望山']);
    const { score, reasons, attendeeMatches } = scoreCalendarCandidate(
      occurrence,
      meeting,
      eventPeople,
    );
    assert.strictEqual(score, 7); // 2 attendees ×2 = 4 (cap 6) + title 3
    assert.deepStrictEqual(attendeeMatches, ['Alex', '苏望山']);
    assert.ok(reasons.some((r) => r.startsWith('2 attendees match')));
    assert.ok(reasons.includes('title similar to event'));
  });

  it('caps attendee points at six', () => {
    const manyMeeting = {
      title: '2026-10-28 - Program Ops - Sync',
      attendees: ['Alex', '苏望山', '林晚风 Leo Lin', 'P4', 'P5'],
    };
    const eventPeople = new Set([
      'Alex',
      '苏望山',
      '林晚风 Leo Lin',
      'P4',
      'P5',
    ]);
    const { score } = scoreCalendarCandidate(occurrence, manyMeeting, eventPeople);
    assert.strictEqual(score, 6); // capped, no title similarity
  });

  it('scores zero when nothing overlaps', () => {
    const { score, reasons } = scoreCalendarCandidate(
      { summary: 'Unrelated', organizer: null, attendees: [] },
      meeting,
      new Set(),
    );
    assert.strictEqual(score, 0);
    assert.deepStrictEqual(reasons, []);
  });
});

describe('rankCalendarCandidates', () => {
  it('ranks scored candidates first and keeps zero-score events after them', () => {
    const meeting = {
      title: '2026-10-28 - Program Ops - 家长会',
      attendees: ['苏望山'],
    };
    const events = [
      {
        id: 'obj1:2026-10-28T09:00:00.000Z',
        uid: 'series-a',
        summary: 'Morning standup',
        startAt: '2026-10-28T09:00:00.000Z',
        endAt: '2026-10-28T09:30:00.000Z',
        organizer: null,
        attendees: [],
      },
      {
        id: 'obj2:2026-10-28T11:00:00.000Z',
        uid: 'series-b',
        summary: '高一年级家长会',
        startAt: '2026-10-28T11:00:00.000Z',
        endAt: '2026-10-28T12:00:00.000Z',
        organizer: null,
        attendees: [{ name: '苏望山 Daniel Su' }],
      },
    ];
    const ranked = rankCalendarCandidates(events, meeting, DIRECTORY);
    assert.strictEqual(ranked.length, 2);
    assert.strictEqual(ranked[0].event.uid, 'series-b');
    assert.strictEqual(ranked[0].score, 5); // 2 + 3
    assert.strictEqual(ranked[0].attendeeMatches[0], '苏望山');
    assert.strictEqual(ranked[1].event.uid, 'series-a');
    assert.strictEqual(ranked[1].score, 0);
  });

  it('breaks score ties by start time', () => {
    const meeting = { title: '2026-10-28 - Program Ops - 同步会', attendees: [] };
    const mk = (id, uid, startAt, summary) => ({
      id,
      uid,
      summary,
      startAt,
      endAt: startAt,
      organizer: null,
      attendees: [],
    });
    const ranked = rankCalendarCandidates(
      [
        mk('a', 'late', '2026-10-28T14:00:00.000Z', '项目同步会'),
        mk('b', 'early', '2026-10-28T08:00:00.000Z', '同步会安排'),
      ],
      meeting,
      DIRECTORY,
    );
    assert.strictEqual(ranked.length, 2);
    assert.strictEqual(ranked[0].event.uid, 'early');
  });
});
