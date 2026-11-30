-- Additive read-model tables for the profile-scoped Hermes runtime task
-- status (upstream 20261117000000–20261117003000 folded into final state).
CREATE TABLE "hermes_status_source" (
    "source_id" TEXT NOT NULL,
    "profile" TEXT NOT NULL,
    "epoch" TEXT NOT NULL DEFAULT '',
    "applied_cursor" BIGINT NOT NULL DEFAULT 0,
    "collector_heartbeat" TIMESTAMPTZ,
    "producer_health" TEXT NOT NULL DEFAULT 'unknown',
    "coverage" BOOLEAN NOT NULL DEFAULT false,
    "retired_epochs" TEXT[] NOT NULL DEFAULT '{}',
    "gaps" TEXT[] NOT NULL DEFAULT '{}',
    "aliases" JSONB NOT NULL DEFAULT '[]'::jsonb,
    "certificate" JSONB NOT NULL DEFAULT '{}'::jsonb,

    CONSTRAINT "hermes_status_source_pkey" PRIMARY KEY ("source_id","profile")
);

CREATE TABLE "hermes_task_status" (
    "source_id" TEXT NOT NULL,
    "profile" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "task_id" TEXT NOT NULL,
    "session_id" TEXT NOT NULL,
    "parent_id" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "outcome" TEXT NOT NULL,
    "delivery" TEXT NOT NULL,
    "epoch" TEXT NOT NULL,
    "revision" BIGINT NOT NULL,
    "observed_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "hermes_task_status_pkey" PRIMARY KEY ("source_id","profile","epoch","kind","task_id")
);

-- CreateIndex
CREATE INDEX "hermes_task_status_session" ON "hermes_task_status"("source_id","profile","session_id");
