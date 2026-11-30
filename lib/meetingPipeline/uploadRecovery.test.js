import test from 'node:test';
import assert from 'node:assert/strict';

Object.assign(process.env, {
  NEXT_RUNTIME: 'nodejs',
  MEETING_S3_ENDPOINT: 'http://localhost:1',
  MEETING_S3_PUBLIC_BASE: 'http://localhost:1',
  MEETING_S3_ACCESS_KEY: 'fixture',
  MEETING_S3_SECRET_KEY: 'fixture',
});
const { sweepStaleUploads, queueCompletedUpload } =
  await import('./uploadRecovery.js');

function fixture(t, status = 'uploading') {
  const old = new Date(0);
  const uploads = ['first', 'second'].map((id, fileIndex) => ({
    id,
    kind: 'audio',
    fileIndex,
    s3Key: id,
    mode: 'multipart',
    multipartUploadId: id,
    status: fileIndex === 0 ? 'uploaded' : 'uploading',
    lastActivityAt: old,
  }));
  const job = { id: 'job', updatedAt: old, status, step: status, uploads };
  const calls = { abort: [], enqueue: 0, transitions: [], reconcile: 0 };
  const storage = {
    async abortMultipartUpload({ key }) {
      calls.abort.push(key);
    },
    async reconcileUpload() {
      calls.reconcile++;
      return { status: 'uploaded' };
    },
  };
  const enqueue = () => {
    calls.enqueue++;
  };
  const run = () => sweepStaleUploads(enqueue, storage);
  const hooks = {};
  const matches = (where) => {
    if (where.id && where.id !== job.id) return false;
    if (
      where.status &&
      !(where.status.in || [where.status]).includes(job.status)
    )
      return false;
    if (where.step && where.step !== job.step) return false;
    if (where.updatedAt instanceof Date && +where.updatedAt !== +job.updatedAt)
      return false;
    if (where.updatedAt?.lt && job.updatedAt >= where.updatedAt.lt)
      return false;
    if (where.AND && !matches(where.AND)) return false;
    if (
      where.uploads?.some &&
      !uploads.some(
        (file) =>
          !where.uploads.some.lastActivityAt ||
          file.lastActivityAt < where.uploads.some.lastActivityAt.lt,
      )
    )
      return false;
    if (
      where.uploads?.none &&
      uploads.some(
        (file) => file.lastActivityAt >= where.uploads.none.lastActivityAt.gte,
      )
    )
      return false;
    return true;
  };
  globalThis.__prisma = {
    meetingJob: {
      async findMany({ where }) {
        const rows = matches(where) ? [structuredClone(job)] : [];
        hooks.afterScan?.();
        return rows;
      },
      async updateMany({ where, data }) {
        if (!matches(where)) return { count: 0 };
        calls.transitions.push(data.step);
        Object.assign(job, { updatedAt: new Date() }, data);
        return { count: 1 };
      },
    },
    meetingUpload: {
      async updateMany({ where, data }) {
        if (!matches(where.job)) return { count: 0 };
        Object.assign(
          uploads.find((file) => file.id === where.id),
          data,
        );
        return { count: 1 };
      },
    },
  };
  t.after(() => {
    delete globalThis.__prisma;
  });
  return { job, calls, storage, hooks, enqueue, run };
}

test('recent activity on any file protects the whole submission, including after selection', async (t) => {
  const { job, calls, hooks, run } = fixture(t);
  job.uploads[1].lastActivityAt = new Date();
  await run();
  job.uploads[1].lastActivityAt = new Date(0);
  hooks.afterScan = () => {
    job.uploads[1].lastActivityAt = new Date();
  };
  await run();
  assert.equal(job.status, 'uploading');
  assert.deepEqual(calls, {
    abort: [],
    enqueue: 0,
    transitions: [],
    reconcile: 0,
  });
});

test('a completing job cancelled after selection gets no storage work or queue notification', async (t) => {
  const { job, calls, hooks, run } = fixture(t, 'completing');
  hooks.afterScan = () => {
    job.status = 'cancelled';
  };
  await run();
  assert.equal(job.status, 'cancelled');
  assert.deepEqual(calls, {
    abort: [],
    enqueue: 0,
    transitions: [],
    reconcile: 0,
  });
});

test('a late completion cannot overwrite cancellation or queue a job claimed by recovery', async (t) => {
  const { job, calls, storage, enqueue, run } = fixture(t, 'completing');
  storage.reconcileUpload = async () => {
    const queued = await queueCompletedUpload(
      job.id,
      {},
      { step: 'completing' },
      enqueue,
    );
    assert.equal(queued, false);
    job.status = 'cancelled';
    return { status: 'uploaded' };
  };
  const counts = await run();
  assert.equal(job.status, 'cancelled');
  assert.equal(counts.recovered, 0);
  assert.equal(job.uploads[1].status, 'uploading');
  assert.equal(calls.enqueue, 0);
  assert.deepEqual(calls.abort, []);
});

test('overlapping completion sweeps recover the files and enqueue exactly once', async (t) => {
  const { job, calls, run } = fixture(t, 'completing');
  await Promise.all([run(), run()]);
  await run();
  assert.equal(job.status, 'queued');
  assert.deepEqual(
    job.audioFiles.map((file) => file.key),
    ['first', 'second'],
  );
  assert.equal(calls.enqueue, 1);
  assert.equal(calls.reconcile, 1);
  assert.deepEqual(calls.abort, []);
});

test('a failed multipart abort can resume cleanup after the recovery claim expires', async (t) => {
  const { job, calls, storage, run } = fixture(t);
  let fail = true;
  storage.abortMultipartUpload = async ({ key }) => {
    if (fail) throw new Error('storage unavailable');
    if (key === 'first')
      throw Object.assign(new Error('already gone'), { name: 'NoSuchUpload' });
    calls.abort.push(key);
  };
  assert.equal((await run()).errors, 1);
  assert.equal(job.step, 'expiring-upload');
  assert.equal((await run()).aborted, 0);
  job.updatedAt = new Date(0);
  fail = false;
  assert.equal((await run()).aborted, 1);
  assert.equal(job.status, 'failed');
  assert.deepEqual(calls.abort, ['second']);
  assert.equal(calls.enqueue, 0);
});
