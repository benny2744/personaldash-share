import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { groupSessions, orderSessionsByPin } from './sessionOrder.js';

const session = (id, extra = {}) => ({ id, ...extra });

describe('orderSessionsByPin', () => {
  it('returns the list unchanged when there are no pins', () => {
    const sessions = [session('a'), session('b')];
    assert.equal(orderSessionsByPin(sessions, []), sessions);
    assert.equal(orderSessionsByPin(sessions, undefined), sessions);
  });

  it('floats pinned sessions first, in pin order', () => {
    const sessions = [session('a'), session('b'), session('c')];
    const ordered = orderSessionsByPin(sessions, ['c', 'a']);
    assert.deepEqual(
      ordered.map((s) => s.id),
      ['c', 'a', 'b'],
    );
  });

  it('keeps unpinned sessions in their existing order', () => {
    const sessions = [session('a'), session('b'), session('c'), session('d')];
    const ordered = orderSessionsByPin(sessions, ['d']);
    assert.deepEqual(
      ordered.map((s) => s.id),
      ['d', 'a', 'b', 'c'],
    );
  });

  it('ignores pin ids that are not in the list (deleted sessions)', () => {
    const sessions = [session('a'), session('b')];
    const ordered = orderSessionsByPin(sessions, ['gone', 'b']);
    assert.deepEqual(
      ordered.map((s) => s.id),
      ['b', 'a'],
    );
  });

  it('falls back to session_id when id is missing', () => {
    const sessions = [{ session_id: 'a' }, { session_id: 'b' }];
    const ordered = orderSessionsByPin(sessions, ['b']);
    assert.deepEqual(
      ordered.map((s) => s.session_id),
      ['b', 'a'],
    );
  });

  it('deduplicates pin ids and ignores invalid entries', () => {
    const sessions = [session('a'), session('b'), session('c')];
    const ordered = orderSessionsByPin(sessions, ['b', 7, null, 'b', '']);
    assert.deepEqual(
      ordered.map((s) => s.id),
      ['b', 'a', 'c'],
    );
  });
});

describe('groupSessions', () => {
  const now = new Date(2026, 11, 12, 15).getTime();
  const at = (day, hour = 12) => new Date(2026, 11, day, hour).getTime();
  const row = (id, time, status = null, extra = {}) => ({
    id,
    session: { last_active: time, ...extra },
    status,
  });
  const summarize = (groups) =>
    groups.map(({ label, rows }) => [label, rows.map((item) => item.id)]);

  it('groups each unique session, prioritizing pins and observed activity', () => {
    const rows = [
      row('today', at(12)),
      row('pin-a', at(1), { tone: 'working' }),
      row('yesterday', at(11)),
      row('pin-b', at(11)),
      row('work', at(3), { tone: 'working' }),
      row('attention', at(3), { tone: 'attention' }),
      row('week', at(5)),
      row('older', at(4)),
      row('unknown', null, null, { is_active: true }),
      row('fallback', null, null, { started_at: at(12) / 1000 }),
      row('today', at(3)),
    ];
    assert.deepEqual(summarize(groupSessions(rows, { now, pinnedIds: ['pin-b', 'pin-a', 'pin-b', 'missing'] })), [
      ['Pinned', ['pin-b', 'pin-a']],
      ['Active', ['work', 'attention']],
      ['Today', ['today', 'fallback']],
      ['Yesterday', ['yesterday']],
      ['Previous 7 days', ['week']],
      ['Older', ['older', 'unknown']],
    ]);
  });

  it('uses local midnight boundaries with seconds and millisecond timestamps', () => {
    const midnight = new Date(2026, 11, 12).getTime();
    const yesterday = new Date(2026, 11, 11).getTime();
    const week = new Date(2026, 11, 5).getTime();
    const groups = groupSessions([
      row('today', midnight / 1000),
      row('yesterday-late', midnight - 1),
      row('yesterday', yesterday),
      row('week', yesterday - 1),
      row('week-boundary', week),
      row('old', week - 1),
      row('future', at(13)),
    ], { now });
    assert.deepEqual(summarize(groups), [
      ['Today', ['today', 'future']],
      ['Yesterday', ['yesterday-late', 'yesterday']],
      ['Previous 7 days', ['week', 'week-boundary']],
      ['Older', ['old']],
    ]);
  });

  it('keeps server search ranking and deduplicates without promoting pins', () => {
    const rows = [row('a', at(12)), row('b', at(11), { tone: 'working' }), row('a', at(10))];
    assert.deepEqual(summarize(groupSessions(rows, { now, searching: true, pinnedIds: ['b'] })), [
      ['Search results', ['a', 'b']],
    ]);
    assert.deepEqual(groupSessions([], { searching: true }), []);
  });
});
