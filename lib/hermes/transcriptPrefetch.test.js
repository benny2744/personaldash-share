import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  PREFETCH_SESSION_LIMIT,
  prefetchTranscript,
  selectPrefetchTargets,
  sessionIdFromRow,
  transcriptNeedsPrefetch,
  fetchPreviewExchange,
} from './transcriptPrefetch.js';

testPreview();
function testPreview() {
  it('reads at most four latest pages and rejects stale or wrong-owner results', async () => {
    let calls = 0;
    const fetchMessages = async () => ({ session_id: 's', profile: 'p', messages: Array.from({ length: 32 }, (_, i) => ({ id: ++calls, role: 'tool', content: String(i) })) });
    assert.deepEqual(await fetchPreviewExchange({ sessionId: 's', profile: 'p', fetchMessages, isCurrent: () => true }), []);
    assert.equal(calls, 128);
    assert.deepEqual(await fetchPreviewExchange({ sessionId: 's', profile: 'p', fetchMessages, isCurrent: () => false }), []);
    await assert.rejects(fetchPreviewExchange({ sessionId: 's', profile: 'p', fetchMessages: async () => ({ session_id: 'wrong', profile: 'p', messages: [] }), isCurrent: () => true }));
  });
}

const row = (id, extra = {}) => ({ id, ...extra });

// Minimal store double covering writeTranscript (putRecord) and the
// diagnostics markSync it triggers (getMeta/putMeta).
function makeStore() {
  const records = [];
  const meta = new Map();
  return {
    records,
    async putRecord(record) {
      records.push(record);
    },
    async getRecord() {
      return null;
    },
    async touchRecord() {},
    async getMeta(key) {
      return meta.get(key) || null;
    },
    async putMeta(key, value) {
      meta.set(key, value);
    },
  };
}

describe('sessionIdFromRow', () => {
  it('prefers session_id over id and handles bare strings', () => {
    assert.equal(sessionIdFromRow({ session_id: 'a', id: 'b' }), 'a');
    assert.equal(sessionIdFromRow({ id: 'b' }), 'b');
    assert.equal(sessionIdFromRow('c'), 'c');
    assert.equal(sessionIdFromRow(null), null);
    assert.equal(sessionIdFromRow({}), null);
  });
});

describe('selectPrefetchTargets', () => {
  it('picks at most the configured limit, most recent first', () => {
    const sessions = [row('a'), row('b'), row('c'), row('d')];
    const picked = selectPrefetchTargets(sessions);
    assert.deepEqual(picked, [row('a'), row('b'), row('c'), row('d')]);
    assert.deepEqual(
      selectPrefetchTargets(sessions, { limit: 2 }).map((r) => r.id),
      ['a', 'b'],
    );
  });

  it('caps at PREFETCH_SESSION_LIMIT by default', () => {
    const sessions = Array.from({ length: 20 }, (_, i) => row(`s${i}`));
    assert.equal(selectPrefetchTargets(sessions).length, PREFETCH_SESSION_LIMIT);
  });

  it('excludes active session ids (live + stored forms)', () => {
    const sessions = [row('live'), row('stored'), row('other')];
    const picked = selectPrefetchTargets(sessions, {
      excludeIds: ['live', 'stored', null],
    });
    assert.deepEqual(picked.map((r) => r.id), ['other']);
  });

  it('dedupes and skips rows without an id', () => {
    const sessions = [row('a'), {}, row('a'), row('b'), null];
    const picked = selectPrefetchTargets(sessions);
    assert.deepEqual(picked.map((r) => r.id), ['a', 'b']);
  });

  it('tolerates non-array input', () => {
    assert.deepEqual(selectPrefetchTargets(null), []);
    assert.deepEqual(selectPrefetchTargets(undefined), []);
  });
});

describe('transcriptNeedsPrefetch', () => {
  const cached = {
    canonicalCount: 10,
    lastMessageId: 42,
    lastActivityAt: 1000,
  };

  it('wants a prefetch when nothing is cached', () => {
    assert.equal(transcriptNeedsPrefetch(null, row('a')), true);
  });

  it('wants a prefetch when session metadata is missing (unknown state)', () => {
    assert.equal(transcriptNeedsPrefetch(cached, null), true);
  });

  it('skips when the cache matches the session row exactly', () => {
    assert.equal(
      transcriptNeedsPrefetch(cached, { message_count: 10, last_activity_at: 1000 }),
      false,
    );
  });

  it('wants a prefetch on growth, shrink, or activity change', () => {
    assert.equal(
      transcriptNeedsPrefetch(cached, { message_count: 15, last_activity_at: 1000 }),
      true,
    );
    assert.equal(
      transcriptNeedsPrefetch(cached, { message_count: 9, last_activity_at: 1000 }),
      true,
    );
    assert.equal(
      transcriptNeedsPrefetch(cached, { message_count: 10, last_activity_at: 1001 }),
      true,
    );
  });
});

describe('prefetchTranscript', () => {
  const messages = [
    { id: 1, role: 'user', content: 'hi' },
    { id: 2, role: 'assistant', content: 'hello' },
  ];

  it('does not write when selection changes during the fetch', async () => {
    let resolveFetch;
    let current = true;
    const store = makeStore();
    const flight = prefetchTranscript({ sessionId: 's1', profile: 'work', store,
      isCurrent: () => current,
      fetchMessages: () => new Promise(resolve => { resolveFetch = resolve; }),
    });
    current = false;
    resolveFetch({ session_id: 's1', profile: 'work', messages });
    assert.equal((await flight).mode, 'stale');
    assert.equal(store.records.length, 0);
  });

  it('tracks the pending write before awaiting it and skips a stale snapshot', async () => {
    let finishWrite;
    let current = true;
    let tracked;
    const snapshots = [];
    const store = makeStore();
    store.putRecord = () => new Promise(resolve => { finishWrite = resolve; });
    const flight = prefetchTranscript({ sessionId: 's1', profile: 'work', store,
      fetchMessages: async () => ({ session_id: 's1', profile: 'work', messages }),
      isCurrent: () => current, onWrite: write => { tracked = write; },
      onSnapshot: (...args) => snapshots.push(args),
    });
    await Promise.resolve();
    assert.ok(tracked instanceof Promise);
    assert.equal(typeof finishWrite, 'function');
    current = false;
    finishWrite();
    assert.equal((await flight).mode, 'stale');
    await tracked;
    assert.deepEqual(snapshots, []);
  });

  it('publishes valid snapshots with the verified serving profile', async () => {
    const snapshots = [];
    const run = (profile, history) => prefetchTranscript({ sessionId: 's1', profile,
      sessionRow: { title: 'Title' }, store: makeStore(),
      fetchMessages: async () => history, onSnapshot: (...args) => snapshots.push(args),
    });
    await run('work', { session_id: 's1', profile: 'work', messages });
    assert.deepEqual(snapshots, [[messages, 'Title', 'work']]);
    await run('', { session_id: 's1', profile: 'work', messages });
    await run('work', { session_id: 's1', profile: 'work', messages: [{ id: 1 }] });
    await assert.rejects(run('work', { session_id: 'other', profile: 'work', messages }), /identity/i);
    assert.deepEqual(snapshots, [[messages, 'Title', 'work'], [messages, 'Title', 'work']]);
  });

  it('exposes and propagates a rejected write without publishing a snapshot', async () => {
    const store = makeStore();
    store.putRecord = async () => { throw new Error('write failed'); };
    let tracked;
    let snapshots = 0;
    const flight = prefetchTranscript({ sessionId: 's1', profile: 'work', store,
      fetchMessages: async () => ({ session_id: 's1', profile: 'work', messages }),
      onWrite: write => { tracked = write; }, onSnapshot: () => { snapshots++; },
    });
    await assert.rejects(flight, /write failed/);
    await assert.rejects(tracked, /write failed/);
    assert.equal(snapshots, 0);
  });

  it('fetches the full transcript and writes it with a cursor under the profile namespace', async () => {
    const store = makeStore();
    const fetches = [];
    const result = await prefetchTranscript({
      sessionId: 's1',
      sessionRow: { id: 's1', title: 'T', message_count: 2, last_activity_at: 7 },
      cached: null,
      fetchMessages: async (id) => {
        fetches.push(id);
        return { session_id: 's1', profile: 'work', messages };
      },
      store,
      profile: 'work',
    });

    assert.deepEqual(fetches, ['s1']);
    assert.equal(result.mode, 'prefetched');
    assert.equal(result.count, 2);
    assert.equal(store.records.length, 1);
    const record = store.records[0];
    assert.equal(record.id, 'transcript:named:work:s1');
    assert.equal(record.data.title, 'T');
    assert.equal(record.data.canonicalCount, 2);
    assert.equal(record.data.messageCount, 2);
    assert.equal(record.data.lastMessageId, 2);
    assert.equal(record.data.lastActivityAt, 7);
    assert.deepEqual(record.data.messages, messages);
  });

  it('falls back to the cached title when the row has none', async () => {
    const store = makeStore();
    await prefetchTranscript({
      sessionId: 's1',
      sessionRow: { id: 's1', message_count: 2, last_activity_at: 7 },
      cached: { title: 'old title' },
      fetchMessages: async () => ({ session_id: 's1', profile: 'work', messages }),
      store,
    });
    assert.equal(store.records[0].data.title, 'old title');
  });

  it('reports empty without writing when the transcript has no rows', async () => {
    const store = makeStore();
    const result = await prefetchTranscript({
      sessionId: 's1',
      sessionRow: null,
      cached: null,
      fetchMessages: async () => ({ session_id: 's1', profile: 'work', messages: [] }),
      store,
    });
    assert.equal(result.mode, 'empty');
    assert.equal(store.records.length, 0);
  });

  it('propagates fetch failures to the caller', async () => {
    await assert.rejects(
      prefetchTranscript({
        sessionId: 's1',
        sessionRow: null,
        cached: null,
        fetchMessages: async () => {
          throw new Error('network down');
        },
        store: makeStore(),
      }),
      /network down/,
    );
  });
});

it('does not cache a foreign transcript envelope', async () => {
  const store = makeStore();
  await assert.rejects(() => prefetchTranscript({sessionId:'B', profile:'work', store, fetchMessages:async()=>({session_id:'A',profile:'work',messages:[{id:1,content:'foreign'}]})}), /identity/i);
  assert.equal(store.records.length, 0);
});

it('rejects missing or mismatched profile without writing', async () => {
  for (const profile of [undefined, 'other']) {
    const store=makeStore();
    await assert.rejects(()=>prefetchTranscript({sessionId:'s1',profile:'work',store,fetchMessages:async()=>({session_id:'s1',profile,messages:[{id:1}]})}),/identity/i);
    assert.equal(store.records.length,0);
  }
});
