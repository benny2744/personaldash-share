/**
 * lib/taskReminder.js — Periodic worker that checks for tasks with upcoming due dates
 * and sends push notifications to all subscribed clients.
 */

import prisma from './db.js';
import { sendPushNotification, isPushConfigured } from './push.js';

const CHECK_INTERVAL_MS = 60_000;

let intervalId = null;
let startupTimer = null;

export async function checkAndNotify(now = new Date()) {
  if (!isPushConfigured()) return;

  try {
    const in15Min = new Date(now.getTime() + 15 * 60 * 1000);
    const endOfDay = new Date(now);
    endOfDay.setHours(23, 59, 59, 999);

    await prisma.taskReminderReceipt.deleteMany({ where: { expiresAt: { lt: now } } });

    // Find tasks due within the next 15 minutes or at end of day that haven't been notified
    const upcomingTasks = await prisma.task.findMany({
      where: {
        status: { notIn: ['Done', 'done', 'Archived', 'archived'] },
        whenDate: {
          gte: now,
          lte: new Date(Math.max(+endOfDay, +in15Min)),
        },
        note: { deletedAt: null },
      },
      select: { id: true, whenDate: true },
    });

    if (upcomingTasks.length === 0) return;

    const subscriptions = await prisma.pushSubscription.findMany();
    if (subscriptions.length === 0) return;

    const tasksDueSoon = upcomingTasks.filter((task) => {
      if (!task.whenDate) return false;
      const due = new Date(task.whenDate);
      return due <= in15Min;
    });

    const tasksDueToday = upcomingTasks.filter((task) => {
      if (!task.whenDate) return false;
      const due = new Date(task.whenDate);
      return due > in15Min && due <= endOfDay;
    });

    const expiresAt = new Date(endOfDay.getTime() + 86_400_000);
    for (const sub of subscriptions) {
      const deliver = async (keys, title, describe) => {
        if (!keys.length) return;
        const claimed = await prisma.taskReminderReceipt.createManyAndReturn({
          data: keys.map(key => ({ subscriptionId: sub.id, key, expiresAt })),
          skipDuplicates: true,
          select: { key: true },
        });
        if (!claimed.length) return;
        try {
          await sendPushNotification(sub, { title, body: describe(claimed.length), url: '/tasks' });
        } catch (error) {
          if ([404, 410].includes(error.statusCode)) {
            await prisma.pushSubscription.deleteMany({ where: { id: sub.id } });
          } else {
            await prisma.taskReminderReceipt.deleteMany({
              where: { subscriptionId: sub.id, key: { in: claimed.map(row => row.key) } },
            });
          }
          throw error;
        }
      };

      try {
        await deliver(tasksDueSoon.map(task => 'due:' + task.id + ':' + task.whenDate.toISOString()),
          'Task Due Soon', count => count + ' task(s) due in the next 15 minutes');
        if (tasksDueToday.length && now.getHours() >= 8 && now.getHours() <= 10) {
          await deliver(['summary:' + endOfDay.toISOString()], 'Tasks Due Today',
            () => 'You have ' + tasksDueToday.length + ' task(s) due today');
        }
      } catch (error) {
        console.error('[reminder] Delivery failed:', error.message);
      }
    }
  } catch (err) {
    console.error('[reminder] Error checking tasks:', err.message);
  }
}

export function startTaskReminder() {
  if (intervalId) return;
  console.log('[reminder] Starting task reminder worker');
  // Run once on startup after a short delay
  startupTimer = setTimeout(checkAndNotify, 30_000);
  intervalId = setInterval(checkAndNotify, CHECK_INTERVAL_MS);
}

export function stopTaskReminder() {
  clearTimeout(startupTimer);
  startupTimer = null;
  if (intervalId) {
    clearInterval(intervalId);
    intervalId = null;
    console.log('[reminder] Stopped task reminder worker');
  }
}
