CREATE TABLE "task_reminder_receipts" (
    "subscription_id" TEXT NOT NULL REFERENCES "push_subscriptions"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "key" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    PRIMARY KEY ("subscription_id", "key")
);
CREATE INDEX "task_reminder_receipts_expires_at_idx" ON "task_reminder_receipts"("expires_at");
