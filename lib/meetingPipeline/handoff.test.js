import test from 'node:test';
import assert from 'node:assert/strict';
import { createMeetingQueueWorker } from './queueWorker.js';

process.env.NEXT_RUNTIME = 'nodejs';
const { meetingJobStage, claimQueuedMeetingJob, updateProcessingMeetingJob, listActiveAudioKeys, listRecentlyFinishedAudioKeys } =
  await import('./jobsDb.js');

test('routes persisted transcript or valid pass1 to notes, otherwise audio to ASR', () => {
  assert.equal(meetingJobStage({ audioKey: 'a' }), 'asr');
  assert.equal(
    meetingJobStage({ audioKey: 'a', rawTranscript: 'words' }),
    'notes',
  );
  assert.equal(
    meetingJobStage({ pass1Json: '{"cleanedTranscript":"words"}' }),
    'notes',
  );
  assert.equal(meetingJobStage({ audioKey: 'a', pass1Json: '{broken' }), 'asr');
  assert.equal(meetingJobStage({}), null);
});

test('an unfinished direct upload is not failed by the ASR claim loop', async () => {
  globalThis.__prisma = {
    meetingJob: {
      findMany: async () => [{ id: 'uploading', status: 'queued', step: 'upload' }],
      updateMany: async () => assert.fail('an unfinished upload must never be changed'),
    },
  };
  try {
    assert.equal(await claimQueuedMeetingJob('asr', new Set()), null);
  } finally {
    delete globalThis.__prisma;
  }
});

test('startup GC protects upload child keys and parked supplementary documents', async () => {
  const rows = [
    { status: 'uploading', uploads: [{ s3Key: 'audio/a' }] },
    { status: 'completing', uploads: [{ s3Key: 'audio/b' }, { s3Key: 'supp/b' }] },
    { status: 'queued', supplementaryFiles: [{ key: 'supp/c' }] },
    { status: 'failed', uploads: [{ s3Key: 'audio/d' }] },
  ];
  globalThis.__prisma = {
    meetingJob: {
      findMany: async ({ where, select }) => rows
        .filter((row) => where.status.in.includes(row.status))
        .map((row) => Object.fromEntries(Object.entries(row).filter(([key]) => select[key]))),
    },
  };
  try {
    assert.deepEqual(await listActiveAudioKeys(), ['audio/a', 'audio/b', 'supp/b', 'supp/c']);
    assert.deepEqual(await listRecentlyFinishedAudioKeys(), ['audio/d']);
  } finally {
    delete globalThis.__prisma;
  }
});

test('claim, guarded handoff and active reservation protect a requeue', async () => {
  const row = {
    id: 'job',
    status: 'queued',
    audioKey: 'audio',
    audioSize: 1,
    audioFiles: null,
    rawTranscript: null,
    pass1Json: null,
    startedAt: null,
  };
  globalThis.__prisma = {
    meetingJob: {
      findMany: async () => (row.status === 'queued' ? [{ ...row }] : []),
      findUnique: async () => ({ ...row }),
      updateMany: async ({ where, data }) => {
        if (row.id !== where.id || row.status !== where.status)
          return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      },
    },
  };
  try {
    const active = new Set();
    assert.equal((await claimQueuedMeetingJob('asr', active)).id, row.id);
    assert.deepEqual(
      await updateProcessingMeetingJob(row.id, {
        rawTranscript: 'words',
        asrChars: 5,
        status: 'queued',
        step: 'notes_queued',
      }),
      { count: 1 },
    );
    assert.equal(await claimQueuedMeetingJob('notes', active), null);
    active.delete(row.id);
    assert.equal(
      (await claimQueuedMeetingJob('notes', active)).rawTranscript,
      'words',
    );
    row.status = 'queued'; // cancelled then requeued while the notes runner is still settling
    assert.deepEqual(
      await updateProcessingMeetingJob(row.id, { status: 'failed' }),
      { count: 0 },
    );
    assert.equal(await claimQueuedMeetingJob('notes', active), null);
    assert.equal(row.status, 'queued');
    active.delete(row.id);
    assert.equal((await claimQueuedMeetingJob('notes', active)).id, row.id);
  } finally {
    delete globalThis.__prisma;
  }
});

test('the ASR lane keeps moving while the note lane is occupied', { timeout: 1500 }, async () => {
  const rows = ['A', 'B', 'C'].map((id) => ({ id, audioKey: id, status: 'queued' }));
  const aNotes = Promise.withResolvers();
  const releaseA = Promise.withResolvers();
  const bAsr = Promise.withResolvers();
  const releaseB = Promise.withResolvers();
  const cAsr = Promise.withResolvers();
  const done = Promise.withResolvers();
  const events = [];
  globalThis.__prisma = {
    meetingJob: {
      findMany: async () => rows.filter((row) => row.status === 'queued').map((row) => ({ ...row })),
      findUnique: async ({ where }) => ({ ...rows.find((row) => row.id === where.id) }),
      updateMany: async ({ where, data }) => {
        const row = rows.find((row) => row.id === where.id && row.status === where.status);
        if (!row) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      },
    },
  };
  const kick = createMeetingQueueWorker({
    claim: claimQueuedMeetingJob,
    run: {
      asr: async (id) => {
        events.push(`asr:${id}`);
        if (id === 'B') {
          await aNotes.promise;
          bAsr.resolve();
          await releaseB.promise;
        }
        if (id === 'C') cAsr.resolve();
        await updateProcessingMeetingJob(id, { rawTranscript: id, status: 'queued', step: 'notes_queued' });
      },
      notes: async (id) => {
        events.push(`notes:${id}`);
        if (id === 'A') {
          aNotes.resolve();
          await releaseA.promise;
        }
        await updateProcessingMeetingJob(id, { status: 'done' });
        if (id === 'C') done.resolve();
      },
    },
    onError: (error) => done.resolve(error),
  });
  try {
    const drain = kick();
    await bAsr.promise;
    const anotherKick = kick();
    await new Promise(setImmediate);
    assert.deepEqual(events.slice().sort(), ['asr:A', 'asr:B', 'notes:A']);
    releaseB.resolve();
    await cAsr.promise;
    assert.equal(rows[1].status, 'queued');
    assert.equal(rows[1].rawTranscript, 'B');
    releaseA.resolve();
    assert.equal(await done.promise, undefined);
    await drain;
    await anotherKick;
    assert.deepEqual(events.filter((e) => e.startsWith('notes:')), ['notes:A', 'notes:B', 'notes:C']);
  } finally {
    releaseA.resolve();
    releaseB.resolve();
    delete globalThis.__prisma;
  }
});
