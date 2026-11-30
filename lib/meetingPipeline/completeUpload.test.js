import test from 'node:test';
import assert from 'node:assert/strict';

test('a repeated completion returns the observed job without touching storage or queuing work', async () => {
  process.env.NEXT_RUNTIME = 'nodejs';
  process.env.MEETING_S3_ENDPOINT = 'http://localhost:1';
  process.env.MEETING_S3_PUBLIC_BASE = 'http://localhost:1';
  process.env.MEETING_S3_ACCESS_KEY = 'test';
  process.env.MEETING_S3_SECRET_KEY = 'test';
  let status;
  globalThis.__prisma = {
    meetingJob: { findUnique: async () => ({ id: 'fixture', status }) },
    // Any unexpected write or storage lookup fails this test.
  };
  const { POST } = await import('../../app/api/meetings/uploads/[id]/complete/route.js');
  for (status of ['done', 'queued', 'processing', 'completing', 'cancelled', 'failed']) {
    const response = await POST(null, { params: { id: 'fixture' } });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).status, status);
  }
});
