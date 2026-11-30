import config from '../config';
import {
  claimStaleUpload,
  listStaleUploadJobs,
  markRecoveredUpload,
  transitionMeetingJob,
} from './jobsDb';
import * as meetingStorage from './storage';
import { meetingFilesFromUploads } from './uploadHelpers';

export async function queueCompletedUpload(jobId, files, guard, enqueue) {
  const queued = await transitionMeetingJob(
    jobId,
    ['completing'],
    {
      ...files,
      status: 'queued',
      step: 'queued',
      error: null,
    },
    guard,
  );
  if (queued) enqueue();
  return queued;
}

async function recoverFiles(job, guard, storage) {
  for (const upload of job.uploads) {
    if (upload.status === 'uploaded') continue;
    const verdict = await storage.reconcileUpload(upload);
    if (verdict.status === 'completing' && verdict.parts?.length) {
      await storage.completeMultipartUpload({
        key: upload.s3Key,
        uploadId: upload.multipartUploadId,
        parts: verdict.parts.map(({ partNumber, etag }) => ({
          partNumber,
          etag,
        })),
      });
    } else if (verdict.status !== 'uploaded') {
      return false;
    }
    if (!(await markRecoveredUpload(upload.id, job.id, guard))) return false;
  }
  return true;
}

async function abortFiles(uploads, storage) {
  for (const upload of uploads) {
    if (
      upload.mode !== 'multipart' ||
      !upload.multipartUploadId ||
      !upload.s3Key
    )
      continue;
    try {
      await storage.abortMultipartUpload({
        key: upload.s3Key,
        uploadId: upload.multipartUploadId,
      });
    } catch (error) {
      if (
        error?.name !== 'NoSuchUpload' &&
        error?.$metadata?.httpStatusCode !== 404
      )
        throw error;
    }
  }
}

export async function sweepStaleUploads(enqueue, storage = meetingStorage) {
  const cutoff = new Date(Date.now() - config.meetingUploadTtlMs);
  const counts = { recovered: 0, aborted: 0, errors: 0 };
  let jobs;
  try {
    jobs = await listStaleUploadJobs(cutoff);
  } catch (error) {
    console.error('[meeting-upload] stale upload lookup failed', error);
    return { ...counts, errors: 1 };
  }

  for (const job of jobs) {
    try {
      let guard = await claimStaleUpload(job, cutoff);
      if (!guard) continue;
      let reason = 'Upload timed out (inactive past TTL)';
      if (guard.step === 'recovering-upload') {
        const files = meetingFilesFromUploads(job.uploads);
        if (
          files.audioFiles.length &&
          (await recoverFiles(job, guard, storage))
        ) {
          if (await queueCompletedUpload(job.id, files, guard, enqueue))
            counts.recovered++;
          continue;
        }
        reason = 'Upload stalled during completion';
        // Commit the cleanup decision before touching storage. On restart a
        // partially aborted multipart submission resumes cleanup.
        const expiring = { step: 'expiring-upload', updatedAt: new Date() };
        if (
          !(await transitionMeetingJob(job.id, ['completing'], expiring, guard))
        )
          continue;
        guard = expiring;
      }
      await abortFiles(job.uploads, storage);
      const failed = await transitionMeetingJob(
        job.id,
        ['completing'],
        {
          status: 'failed',
          step: 'failed',
          error: reason,
          finishedAt: new Date(),
        },
        guard,
      );
      if (failed) counts.aborted++;
    } catch (error) {
      counts.errors++;
      console.error('[meeting-upload] stale job recovery failed', {
        jobId: job.id,
        error: error.message,
      });
    }
  }
  if (jobs.length)
    console.log('[meeting-upload] stale upload sweep complete', {
      inspected: jobs.length,
      ...counts,
    });
  return counts;
}
