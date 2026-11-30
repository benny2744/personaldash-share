-- Change the default for new ideas without rewriting existing statuses.
ALTER TABLE "ideas" ALTER COLUMN "status" SET DEFAULT 'Captured';
