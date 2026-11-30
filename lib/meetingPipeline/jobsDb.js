import prisma from '@/lib/db';

function withoutUndefined(data) {
  return Object.fromEntries(
    Object.entries(data).filter(([, value]) => value !== undefined),
  );
}

export async function createMeetingJob(data) {
  return prisma.meetingJob.create({
    data: {
      audioName: data.audioName,
      audioSize: data.audioSize,
      audioKey: data.audioKey ?? null,
      audioFiles: data.audioFiles ?? null,
      supplementaryFiles: data.supplementaryFiles ?? null,
      status: data.status || 'queued',
      step: data.step || null,
      participantsText: data.participantsText ?? null,
      uploadSubmissionId: data.uploadSubmissionId ?? null,
    },
  });
}

export async function updateMeetingJob(id, data) {
  return prisma.meetingJob.update({
    where: { id },
    data:
      Object.keys(withoutUndefined(data)).length > 0
        ? withoutUndefined(data)
        : { updatedAt: new Date() },
  });
}

export async function transitionMeetingJob(id, from, data, guard = {}) {
  const result = await prisma.meetingJob.updateMany({
    where: { ...guard, id, status: { in: from } },
    data,
  });
  return result.count > 0;
}

export async function findMeetingJob(id) {
  return prisma.meetingJob.findUnique({
    where: { id },
    include: { uploads: { orderBy: { kind: 'asc' } } },
  });
}

export async function listMeetingJobs({
  activeOnly = false,
  recentCutoff,
  limit = 100,
} = {}) {
  return prisma.meetingJob.findMany({
    where: activeOnly
      ? {
          OR: [
            {
              status: {
                in: ['queued', 'processing', 'uploading', 'completing'],
              },
            },
            ...(recentCutoff ? [{ createdAt: { gte: recentCutoff } }] : []),
          ],
        }
      : undefined,
    orderBy: { createdAt: 'desc' },
    take: limit,
  });
}

/**
 * Jobs in 'processing' state (e.g. found at container startup after a crash or
 * mid-job restart). Used by startup recovery to attempt session-based salvage
 * before falling back to marking them failed.
 */
export async function listProcessingMeetingJobs() {
  return prisma.meetingJob.findMany({
    where: { status: 'processing' },
    orderBy: { createdAt: 'asc' },
  });
}

/**
 * Recent failed jobs, newest first. Used by boot recovery to auto-requeue
 * jobs whose failure was transient (see transientRetry.js). Includes rows
 * with a null finishedAt (never fully marked) as long as updatedAt is fresh.
 */
export async function listFailedJobsSince(cutoff) {
  return prisma.meetingJob.findMany({
    where: {
      status: 'failed',
      OR: [
        { finishedAt: { gte: cutoff } },
        { finishedAt: null, updatedAt: { gte: cutoff } },
      ],
    },
    select: {
      id: true,
      status: true,
      error: true,
      audioKey: true,
      audioFiles: true,
      pass1Json: true,
      rawTranscript: true,
      finishedAt: true,
      updatedAt: true,
      createdAt: true,
    },
    orderBy: { createdAt: 'asc' },
  });
}

/**
 * Startup recovery for jobs left in 'processing' by a container restart.
 *
 * - Pre-format interrupts (no opencode session) that are retryable — audio
 *   still in S3, a pending async ASR task, or a persisted pass1 — are
 *   REQUEUED so the worker automatically resumes them (ASR task resume /
 *   pass1 skip) instead of surfacing a failure.
 * - The rest (format-stage interrupts, handled by the session-salvage path,
 *   and unretryable jobs) keep the existing failed marker.
 */
export async function markQueuedJobsFailed() {
  await prisma.meetingJob.updateMany({
    where: {
      status: 'processing',
      opencodeSessionId: null,
      OR: [
        { audioKey: { not: null } },
        { audioFiles: { not: null } },
        { pass1Json: { not: null } },
        { rawTranscript: { not: null } },
      ],
    },
    data: {
      status: 'queued',
      step: 'queued',
      error: null,
      finishedAt: null,
    },
  });
  await prisma.meetingJob.updateMany({
    where: { status: 'processing' },
    data: {
      status: 'failed',
      step: 'failed',
      error: 'Container restarted mid-job',
      finishedAt: new Date(),
    },
  });
}

function hasAudioFiles(job) {
  return Array.isArray(job?.audioFiles) && job.audioFiles.length > 0;
}

// Route by usable persisted payload, not the presentation step (which retries reset).
export function meetingJobStage(job) {
  let pass1;
  try {
    pass1 = JSON.parse(job.pass1Json || 'null');
  } catch {
    /* invalid checkpoint */
  }
  if ((typeof pass1?.cleanedTranscript === 'string' && pass1.cleanedTranscript.trim()) || job.rawTranscript?.trim()) return 'notes';
  if (job.audioKey || hasAudioFiles(job)) return 'asr';
  return null;
}

export async function updateProcessingMeetingJob(id, data) {
  return prisma.meetingJob.updateMany({
    where: { id, status: 'processing' },
    data: withoutUndefined(data),
  });
}

export async function claimQueuedMeetingJob(stage, activeJobs) {
  const candidates = await prisma.meetingJob.findMany({
    where: { status: 'queued', OR: [{ step: null }, { step: { not: 'upload' } }] },
    select: {
      id: true,
      audioKey: true,
      audioFiles: true,
      rawTranscript: true,
      pass1Json: true,
      startedAt: true,
      updatedAt: true,
      step: true,
    },
    orderBy: { createdAt: 'asc' },
  });
  for (const job of candidates) {
    if (job.step === 'upload' || activeJobs.has(job.id)) continue;
    const candidateStage = meetingJobStage(job);
    if (!candidateStage && stage === 'asr') {
      await prisma.meetingJob.updateMany({
        where: { id: job.id, status: 'queued', updatedAt: job.updatedAt },
        data: { status: 'failed', step: 'failed', error: 'No usable audio or transcript', finishedAt: new Date() },
      });
    }
    if (candidateStage !== stage) continue;
    // Reserve synchronously before the CAS so both in-process lanes exclude it.
    activeJobs.add(job.id);
    try {
      const claimed = await prisma.meetingJob.updateMany({
        where: { id: job.id, status: 'queued', updatedAt: job.updatedAt },
        data: {
          status: 'processing',
          step: 'queued',
          startedAt: job.startedAt || new Date(),
          error: null,
        },
      });
      if (claimed.count) {
        const fullJob = await findMeetingJob(job.id);
        if (fullJob && meetingJobStage(fullJob) === stage) return fullJob;
        // The FIFO snapshot may predate another lane's committed handoff.
        if (fullJob) {
          await updateProcessingMeetingJob(job.id, {
            status: 'queued',
            step: 'queued',
          });
        }
      }
    } catch (error) {
      activeJobs.delete(job.id);
      throw error;
    }
    activeJobs.delete(job.id);
  }
  return null;
}

export async function cancelMeetingJob(id) {
  const updated = await prisma.meetingJob.updateMany({
    where: {
      id,
      status: { in: ['queued', 'processing', 'uploading', 'completing'] },
    },
    data: {
      status: 'cancelled',
      step: 'cancelled',
      error: 'Cancelled by user',
      finishedAt: new Date(),
    },
  });
  if (updated.count === 0) return null;
  return findMeetingJob(id);
}

/**
 * Requeue a failed/cancelled job back to 'queued' so the worker re-processes
 * it. The audio must still be in S3 (job.audioFiles must be present).
 * Clears error/finishedAt and resets step. Returns the job, or null if the
 * job wasn't in a retryable state or has no audio to reprocess.
 */
export async function requeueMeetingJob(id) {
  const job = await findMeetingJob(id);
  const stage = job && meetingJobStage(job);
  if (!stage) return null;
  const updated = await prisma.meetingJob.updateMany({
    where: {
      id,
      status: { in: ['failed', 'cancelled'] },
      updatedAt: job.updatedAt,
    },
    data: {
      status: 'queued',
      step: stage === 'notes' ? 'notes_queued' : 'queued',
      error: null,
      finishedAt: null,
      startedAt: null,
    },
  });
  if (updated.count === 0) return null;
  return findMeetingJob(id);
}

export async function listOrphanedAudioJobs(olderThanMs = 24 * 60 * 60 * 1000) {
  const cutoff = new Date(Date.now() - olderThanMs);
  return prisma.meetingJob.findMany({
    where: {
      status: { in: ['failed', 'cancelled'] },
      finishedAt: { lte: cutoff },
    },
    orderBy: { createdAt: 'asc' },
  });
}

function storageKeysFromJobs(jobs) {
  const keys = [];
  for (const job of jobs) {
    if (job.audioKey) keys.push(job.audioKey);
    for (const upload of job.uploads ?? []) {
      if (upload.s3Key) keys.push(upload.s3Key);
    }
    for (const file of Array.isArray(job.supplementaryFiles) ? job.supplementaryFiles : []) {
      if (file?.key) keys.push(file.key);
    }
    if (hasAudioFiles(job)) {
      for (const file of job.audioFiles) {
        if (file?.key) keys.push(file.key);
      }
    }
  }
  return keys.filter(Boolean);
}

const storedSourceFields = {
  audioKey: true,
  audioFiles: true,
  supplementaryFiles: true,
  uploads: { select: { s3Key: true } },
};

export async function listActiveAudioKeys() {
  const jobs = await prisma.meetingJob.findMany({
    where: {
      status: { in: ['uploading', 'completing', 'queued', 'processing'] },
    },
    select: storedSourceFields,
  });
  return storageKeysFromJobs(jobs);
}

/**
 * Audio keys for failed/cancelled jobs within the grace window. The startup
 * GC must not delete these: the job is retryable and its audio is the only
 * copy. Mirrors the 24h cutoff used by sweepOrphanedMeetingAudio.
 */
export async function listRecentlyFinishedAudioKeys(
  withinMs = 24 * 60 * 60 * 1000,
) {
  const cutoff = new Date(Date.now() - withinMs);
  const jobs = await prisma.meetingJob.findMany({
    where: {
      status: { in: ['failed', 'cancelled'] },
      finishedAt: { gt: cutoff },
    },
    select: storedSourceFields,
  });
  return storageKeysFromJobs(jobs);
}

// ─── MeetingUpload helpers (autochunking upload lifecycle) ───────────────────

export async function createMeetingUploads(jobId, uploads) {
  return prisma.meetingUpload.createMany({
    data: uploads.map((u) => ({
      jobId,
      kind: u.kind,
      fileIndex: u.fileIndex,
      originalName: u.originalName,
      contentType: u.contentType,
      expectedSize: u.expectedSize,
      s3Key: u.s3Key ?? null,
      multipartUploadId: u.multipartUploadId ?? null,
      mode: u.mode ?? 'single',
      status: u.status ?? 'pending',
      parts: u.parts ?? null,
    })),
  });
}

export async function findMeetingUpload(id) {
  return prisma.meetingUpload.findUnique({ where: { id } });
}

export async function listMeetingUploads(jobId) {
  return prisma.meetingUpload.findMany({
    where: { jobId },
    orderBy: [{ kind: 'asc' }, { fileIndex: 'asc' }],
  });
}

export async function updateMeetingUpload(id, data) {
  return prisma.meetingUpload.update({
    where: { id },
    data: withoutUndefined(data),
  });
}

// A storage response can arrive after a cancellation or a newer recovery claim.
export async function markRecoveredUpload(uploadId, jobId, guard) {
  const result = await prisma.meetingUpload.updateMany({
    where: { id: uploadId, job: { id: jobId, status: 'completing', ...guard } },
    data: { status: 'uploaded' },
  });
  return result.count > 0;
}

/**
 * Upsert a part record by partNumber (replace, never append). Retrying a part
 * upload reuses the same S3 part number, so the latest ETag wins.
 */
export async function upsertUploadPart(uploadId, partNumber, etag, size) {
  const upload = await prisma.meetingUpload.findUnique({
    where: { id: uploadId },
    select: { parts: true },
  });
  if (!upload) throw new Error(`MeetingUpload not found: ${uploadId}`);
  const parts = { ...(upload.parts || {}) };
  parts[String(partNumber)] = { partNumber, etag, size };
  return prisma.meetingUpload.update({
    where: { id: uploadId },
    data: {
      parts,
      lastActivityAt: new Date(),
      status: 'uploading',
    },
  });
}

export async function findJobBySubmissionId(submissionId) {
  return prisma.meetingJob.findUnique({
    where: { uploadSubmissionId: submissionId },
    include: { uploads: { orderBy: [{ kind: 'asc' }, { fileIndex: 'asc' }] } },
  });
}

/**
 * Jobs stuck in uploading/completing past the inactivity TTL. Used by the
 * recovery sweeper to abort or reconcile abandoned multipart sessions.
 */
function inactiveSubmission(cutoff) {
  return {
    updatedAt: { lt: cutoff },
    uploads: { some: {}, none: { lastActivityAt: { gte: cutoff } } },
  };
}

export async function listStaleUploadJobs(cutoff) {
  return prisma.meetingJob.findMany({
    where: { ...inactiveSubmission(cutoff), status: { in: ['uploading', 'completing'] } },
    include: { uploads: true },
    orderBy: { createdAt: 'asc' },
  });
}

// Repeat the inactivity predicate at the write. The timestamp also fences
// overlapping sweeps and allows a crashed recovery to be reclaimed after TTL.
export async function claimStaleUpload(job, cutoff) {
  const expiring = job.status === 'uploading' || job.step === 'expiring-upload';
  const guard = { step: expiring ? 'expiring-upload' : 'recovering-upload', updatedAt: new Date() };
  const claimed = await transitionMeetingJob(job.id, [job.status], {
    status: 'completing', ...guard,
  }, { ...inactiveSubmission(cutoff), AND: { updatedAt: job.updatedAt } });
  return claimed ? guard : null;
}
