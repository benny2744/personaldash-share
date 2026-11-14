-- Link a meeting note to ONE calendar occurrence (CalDAV or local agent
-- event). DB-only: never written to note frontmatter. start_at pins the exact
-- occurrence of a recurring series; summary is kept for display resilience
-- when the event later leaves the calendar.
ALTER TABLE "meetings" ADD COLUMN IF NOT EXISTS "calendar_event_uid" TEXT;
ALTER TABLE "meetings" ADD COLUMN IF NOT EXISTS "calendar_event_start_at" TIMESTAMP(3);
ALTER TABLE "meetings" ADD COLUMN IF NOT EXISTS "calendar_event_source" TEXT;
ALTER TABLE "meetings" ADD COLUMN IF NOT EXISTS "calendar_event_summary" TEXT;
CREATE INDEX IF NOT EXISTS "meetings_calendar_event_uid_idx" ON "meetings"("calendar_event_uid");
