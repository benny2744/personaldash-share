import test from 'node:test';
import assert from 'node:assert/strict';
import webPush from 'web-push';

test('a task between hourly polls sends once and a morning summary survives subsequent polls', async (t) => {
  process.env.NEXT_RUNTIME = 'nodejs';
  const vapid = webPush.generateVAPIDKeys();
  process.env.VAPID_PUBLIC_KEY = vapid.publicKey;
  process.env.VAPID_PRIVATE_KEY = vapid.privateKey;
  const now = new Date(2026, 10, 21, 9, 27);
  const due = new Date(2026, 10, 21, 9, 40);
  const sent = [];
  const receipts = new Set();
  globalThis.__prisma = {
    task: { findMany: async () => [{ id: 'a', whenDate: due }, { id: 'b', whenDate: new Date(+now + 3600000) }] },
    pushSubscription: { findMany: async () => [{ id: 'sub' }] },
    taskReminderReceipt: {
      deleteMany: async () => {},
      createManyAndReturn: async ({ data }) => data.filter(({ key }) => {
        if (receipts.has(key)) return false;
        receipts.add(key);
        return true;
      }),
    },
  };
  t.mock.method(webPush, 'sendNotification', async (_sub, payload) => sent.push(JSON.parse(payload).title));
  const { checkAndNotify } = await import('./taskReminder.js');
  await checkAndNotify(now);
  await checkAndNotify(new Date(+now + 60000));
  assert.deepEqual(sent, ['Task Due Soon', 'Tasks Due Today']);
});
