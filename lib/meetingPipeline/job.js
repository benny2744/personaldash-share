import path from 'path';
import { writeNote } from '@/lib/vault';
import { triggerGbrainSync } from '@/lib/gbrainSync';
import config from '@/lib/config';
import { runAsr, runAsrFromTask } from './asr';
import { isClcfError, nextClcfRecovery } from './asrRecovery';
import {
  deleteObjects,
  listAudioKeys,
  presignObject,
  transcodeAudioToMp3,
} from './storage';
import {
  buildMeetingContext,
  contractActionItemsToTaskInputs,
  runPass1Clean,
  runPass4Assemble,
} from './passes';
import { formatMeeting } from './formatMeeting';
import {
  createSession,
  abortSession,
  opencodeTimeoutSignal,
} from './formatAgent';
import { runAgent } from './opencodeClient';
import { uniqueMeetingPath } from './filename';
import {
  claimQueuedMeetingJob,
  findMeetingJob,
  listOrphanedAudioJobs,
  updateMeetingJob,
  updateProcessingMeetingJob,
} from './jobsDb';
import {
  loadMeetingVaultContext,
  expandParticipantsText,
} from './vaultContext';
import { createProposedTaskNotes } from './tasks';
import { enqueueMeetingLintByFilepath } from './linker';
import { enqueueEntityUpdates } from './entityUpdates';
import { createMeetingQueueWorker } from './queueWorker';
import { sweepStaleUploads } from './uploadRecovery';

let workerStarted = false;

async function throwIfCancelled(jobId) {
  const job = await findMeetingJob(jobId);
  if (job?.status !== 'processing') {
    throw Object.assign(new Error('Job cancelled'), { cancelled: true });
  }
}

/**
 * Build an AbortSignal for an opencode call that:
 *  - times out after config.opencodeTimeoutSec, and
 *  - aborts if the meeting job is cancelled mid-call (polled).
 * Returns the signal plus a cleanup fn that must run in a finally block.
 */
function createCancellableSignal(jobId) {
  const controller = new AbortController();
  const timeoutSignal = opencodeTimeoutSignal();
  const combined = AbortSignal.any([controller.signal, timeoutSignal]);
  const timer = setInterval(async () => {
    try {
      const job = await findMeetingJob(jobId);
      if (job?.status !== 'processing') controller.abort();
    } catch {
      /* polling best-effort */
    }
  }, 3000);
  const cleanup = () => clearInterval(timer);
  return { signal: combined, cleanup, controller };
}

async function updateJob(id, data) {
  const result = await updateProcessingMeetingJob(id, data);
  if (!result.count)
    throw Object.assign(new Error('Job no longer processing'), {
      cancelled: true,
    });
  return result;
}

async function setStep(id, step, extra = {}) {
  return updateJob(id, {
    status: 'processing',
    step,
    ...extra,
  });
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

async function safeUpdateJob(id, data) {
  try {
    return await updateJob(id, data);
  } catch (error) {
    console.error('[meeting-pipeline] failed to update job', id, error);
    return null;
  }
}

function isMultiAudioJob(job) {
  return Array.isArray(job?.audioFiles) && job.audioFiles.length > 0;
}

function totalAudioSize(job) {
  if (isMultiAudioJob(job)) {
    return job.audioFiles.reduce((sum, file) => sum + (file?.size || 0), 0);
  }
  return job.audioSize || 0;
}

function audioStorageKeys(job) {
  const keys = [];
  if (job?.audioKey) keys.push(job.audioKey);
  if (isMultiAudioJob(job)) {
    for (const file of job.audioFiles) {
      if (file?.key) keys.push(file.key);
    }
  }
  return keys;
}

function supplementaryStorageKeys(job) {
  const keys = [];
  if (Array.isArray(job?.supplementaryFiles)) {
    for (const file of job.supplementaryFiles) {
      if (file?.key) keys.push(file.key);
    }
  }
  return keys;
}

function allStorageKeys(job) {
  return [...audioStorageKeys(job), ...supplementaryStorageKeys(job)];
}

/**
 * Transcode audio files exceeding the configured threshold to low-bitrate mono
 * MP3 before ASR submission. Returns { files, originalKeys } where files is the
 * possibly-updated audioFiles array and originalKeys are keys that should be
 * deleted AFTER ASR succeeds (kept until then so a transcode failure can retry).
 * Returns null if no transcoding was needed.
 */
async function transcodeForAsr(job, jobId, setStep) {
  const threshold = config.meetingAsrTranscodeThreshold;
  const bitrate = config.meetingAsrTranscodeBitrate;
  if (threshold <= 0) return null;

  // Collect the audio files to check.
  let files = [];
  if (isMultiAudioJob(job)) {
    files = job.audioFiles.map((f) => ({ ...f }));
  } else if (job.audioKey) {
    files = [
      {
        key: job.audioKey,
        name: job.audioName,
        size: job.audioSize,
        type: 'audio/unknown',
        index: 0,
      },
    ];
  }

  const needsTranscode = files.filter((f) => f.size > threshold);
  if (!needsTranscode.length) return null;

  await setStep('transcode', {});
  const originalKeys = [];
  const transcoded = [];
  for (const file of needsTranscode) {
    const destKey = `${jobId}/asr-${file.index}.mp3`;
    console.log('[meeting-pipeline] transcoding for ASR', {
      jobId,
      sourceKey: file.key,
      destKey,
      sourceSize: file.size,
      bitrate,
    });
    const result = await transcodeAudioToMp3({
      sourceKey: file.key,
      destKey,
      bitrate,
    });
    originalKeys.push(file.key);
    transcoded.push({
      originalKey: file.key,
      newKey: result.key,
      newSize: result.size,
      index: file.index,
    });
    console.log('[meeting-pipeline] transcode complete', {
      jobId,
      destKey,
      originalMB: (file.size / 1024 / 1024).toFixed(1),
      transcodedMB: (result.size / 1024 / 1024).toFixed(1),
    });
  }

  // Build the replacement files array, swapping transcoded files.
  const transcodeMap = new Map(transcoded.map((t) => [t.index, t]));
  const updatedFiles = files.map((f) => {
    const t = transcodeMap.get(f.index);
    if (!t) return f;
    return {
      ...f,
      key: t.newKey,
      size: t.newSize,
      type: 'audio/mpeg',
    };
  });
  return { files: updatedFiles, originalKeys };
}

async function safeDeleteStorageKeys(keys, jobId) {
  try {
    await deleteObjects(keys);
  } catch (error) {
    console.error(
      '[meeting-pipeline] failed to delete job storage',
      jobId,
      error,
    );
  }
}

async function safeDeleteJobStorage(job, jobId) {
  await safeDeleteStorageKeys(allStorageKeys(job), jobId);
}

async function safeDeleteAudioStorage(job, jobId) {
  await safeDeleteStorageKeys(audioStorageKeys(job), jobId);
}

async function safeDeleteSupplementaryStorage(job, jobId) {
  await safeDeleteStorageKeys(supplementaryStorageKeys(job), jobId);
}

async function submitAsrFresh(jobId, file, onTaskId) {
  const presignedUrl = await presignObject(file.key);
  await throwIfCancelled(jobId);
  return runAsr(presignedUrl, {
    audioSize: file.size,
    // Transcoded objects are constant-bitrate mono MP3s — an exact bitrate
    // makes the duration-based wait budget accurate for long meetings.
    bitrateKbps: isTranscodedKey(jobId, file.key)
      ? config.meetingAsrTranscodeBitrate
      : undefined,
    onTaskId,
    onPoll: ({ status, elapsedSec, timeoutSec }) =>
      updateJob(jobId, {
        updatedAt: new Date(),
        step: `asr_poll_${status}_${elapsedSec}s/${timeoutSec}s`,
      }),
    throwIfCancelled: () => throwIfCancelled(jobId),
  });
}

/** True for the constant-bitrate MP3 objects our transcode step produces. */
function isTranscodedKey(jobId, key) {
  return String(key || '').startsWith(`${jobId}/asr-`);
}

/**
 * Run ASR for one audio file:
 *  1. resume polling a previously submitted async task when available
 *     (retry after poll timeout / restart);
 *  2. fresh submit otherwise;
 *  3. on CONTENT_LENGTH_CHECK_FAILED (DashScope's download of the public URL
 *     was truncated), escalate through the bounded recovery ladder in
 *     asrRecovery.js: transcode → fresh-URL resubmit → reduced-bitrate
 *     transcode → final resubmit.
 *
 * @returns {Promise<{ text:string, effectiveFile:Object, originalKeys:string[] }>}
 */
async function runAsrWithResume(jobId, { resumeTaskId, file, onTaskId }) {
  const pollOpts = {
    audioSize: file.size,
    bitrateKbps: isTranscodedKey(jobId, file.key)
      ? config.meetingAsrTranscodeBitrate
      : undefined,
    onPoll: ({ status, elapsedSec, timeoutSec }) =>
      updateJob(jobId, {
        updatedAt: new Date(),
        step: `asr_poll_${status}_${elapsedSec}s/${timeoutSec}s`,
      }),
    throwIfCancelled: () => throwIfCancelled(jobId),
  };

  if (resumeTaskId) {
    try {
      const result = await runAsrFromTask(resumeTaskId, pollOpts);
      return { ...result, effectiveFile: file, originalKeys: [] };
    } catch (error) {
      if (error.cancelled) throw error;
      console.warn('[meeting-pipeline] ASR resume failed, resubmitting', {
        jobId,
        resumeTaskId,
        error: errorMessage(error),
      });
    }
  }

  let currentFile = file;
  let originalKeys = [];
  let attempt = 0;
  for (;;) {
    try {
      const result = await submitAsrFresh(
        jobId,
        currentFile,
        // Tasks are recorded against the key actually submitted so a later
        // retry resumes polling even after a CLCF recovery replaced the file.
        (taskId) => onTaskId?.(taskId, currentFile.key, currentFile.size),
      );
      return { ...result, effectiveFile: currentFile, originalKeys };
    } catch (error) {
      if (error.cancelled) throw error;
      if (!isClcfError(error)) throw error;
      const recovery = nextClcfRecovery({
        attempt: attempt + 1,
        jobId,
        index: currentFile.index,
        key: currentFile.key,
        originalKey: originalKeys[0] || null,
        baseBitrate: config.meetingAsrTranscodeBitrate,
      });
      if (!recovery) throw error;
      attempt += 1;
      console.warn(
        '[meeting-pipeline] ASR remote download truncated (CONTENT_LENGTH_CHECK_FAILED); recovering',
        { jobId, attempt, key: currentFile.key, action: recovery.type },
      );
      if (recovery.type === 'transcode') {
        await setStep(jobId, 'transcode', {});
        const transcoded = await transcodeAudioToMp3(recovery);
        if (!originalKeys.length) originalKeys.push(currentFile.key);
        currentFile = {
          ...currentFile,
          key: transcoded.key,
          size: transcoded.size,
          type: 'audio/mpeg',
        };
      }
    }
  }
}

async function runAsrForFile(jobId, file, { asrTaskIds, resumeTaskId }) {
  return runAsrWithResume(jobId, {
    resumeTaskId,
    file,
    // Persist the submitted task id immediately (not just in memory) so a
    // later retry can resume polling it instead of re-submitting. `key` is
    // the key actually submitted (may differ from `file.key` after a CLCF
    // recovery transcode).
    onTaskId: async (taskId, key = file.key) => {
      const existing = asrTaskIds.findIndex((t) => t.key === key);
      if (existing >= 0) {
        asrTaskIds[existing] = { key, taskId };
      } else {
        asrTaskIds.push({ key, taskId });
      }
      await updateJob(jobId, { asrTaskIds });
    },
  });
}

async function transcribeAudioFiles(
  jobId,
  audioFiles,
  { priorTaskIds = [] } = {},
) {
  const priorTaskIdsByKey = new Map(
    priorTaskIds
      .filter((t) => t?.key && t.taskId)
      .map((t) => [t.key, t.taskId]),
  );
  const asrTaskIds = priorTaskIds.map((t) => ({ ...t }));
  const effectiveFiles = audioFiles.map((f) => ({ ...f }));
  const originalKeys = [];
  const texts = [];
  for (let index = 0; index < audioFiles.length; index += 1) {
    const file = audioFiles[index];
    await setStep(jobId, `asr_part_${index + 1}_of_${audioFiles.length}`, {
      asrTaskIds,
    });
    const result = await runAsrForFile(jobId, file, {
      asrTaskIds,
      resumeTaskId: priorTaskIdsByKey.get(file.key) || null,
    });
    if (result.originalKeys.length) {
      // A file was transcoded for the CONTENT_LENGTH fallback; reflect the
      // replacement on the job row so cleanup and retries use the new key.
      originalKeys.push(...result.originalKeys);
      effectiveFiles[index] = result.effectiveFile;
      await safeUpdateJob(jobId, { audioFiles: effectiveFiles });
    }
    texts.push(`--- Part ${index + 1}: ${file.name} ---\n\n${result.text}`);
  }
  await updateJob(jobId, { asrTaskIds });
  return { text: texts.join('\n\n'), effectiveFiles, originalKeys };
}

function buildSupplementaryContext(extracted) {
  if (!extracted?.length) return '';
  const blocks = extracted
    .filter((item) => item?.text?.trim())
    .map((item) => `--- ${item.name} ---\n\n${item.text.trim()}`);
  if (!blocks.length) return '';
  return `\n\n${blocks.join('\n\n')}`;
}

function buildParticipantsContext(text, vaultContext) {
  if (!text?.trim()) return '';
  const { canonicalPeople, resolvedPeople, unresolvedTokens, groupExpansions } =
    expandParticipantsText(text, vaultContext);

  const lines = ['Organizer-provided participants/groups hint:'];
  if (canonicalPeople.length) {
    lines.push(
      `- Organizer-confirmed attendees (guaranteed — include these as attendees): ${canonicalPeople.join(', ')}`,
    );
  }
  if (resolvedPeople.length) {
    lines.push(`- Known attendees: ${resolvedPeople.join(', ')}`);
  }
  for (const [teamName, members] of Object.entries(groupExpansions)) {
    lines.push(
      `- Group "${teamName}": ${members.length ? members.join(', ') : '(no resolved members)'}`,
    );
  }
  if (unresolvedTokens.length) {
    lines.push(
      `- Unrecognized tokens (do not invent notes for these): ${unresolvedTokens.join(', ')}`,
    );
  }
  return lines.join('\n');
}

async function parseSupplementaryFile(jobId, file, sessionID, signal) {
  const presignedUrl = await presignObject(file.key);
  const contentType = file.type || 'application/octet-stream';
  const { text } = await runAgent({
    agent: 'meeting-document-parser',
    title: `Parse document: ${file.name}`,
    prompt: `Extract the raw text from the supplementary document below. Return only the extracted text, no summary.

Document filename: ${file.name}
Content type: ${contentType}
Presigned download URL:
${presignedUrl}

Use the URL to fetch the file. For PDF or Office documents, call POST ${config.libreofficeConverterUrl}/convert with body {"url":"<presigned URL>"} when direct reading fails.`,
    sessionID,
    signal,
    model: config.opencodeParserModel,
  });
  return { name: file.name, text };
}

async function parseSupplementaryFiles(jobId, supplementaryFiles) {
  if (!supplementaryFiles?.length) return [];

  await setStep(jobId, 'parse_supplementary');
  const sessionID = (
    await createSession(
      `Parse supplementary for job ${jobId}`,
      config.opencodeParserModel,
    )
  ).sessionID;
  const { signal, cleanup, controller } = createCancellableSignal(jobId);

  try {
    const results = [];
    for (const file of supplementaryFiles) {
      try {
        await throwIfCancelled(jobId);
        const extracted = await parseSupplementaryFile(
          jobId,
          file,
          sessionID,
          signal,
        );
        results.push(extracted);
      } catch (error) {
        if (error.cancelled) throw error;
        console.error(
          '[meeting-pipeline] supplementary parse failed, skipping',
          jobId,
          file.name,
          error,
        );
      }
    }
    return results;
  } finally {
    cleanup();
    if (signal.aborted || controller.signal.aborted) {
      await abortSession(sessionID);
    }
  }
}

async function runAsrMeetingJob(jobId) {
  let job = await findMeetingJob(jobId);
  if (!job) throw new Error(`Meeting job not found: ${jobId}`);
  let rawTranscript;
  let transcodeOriginalKeys = [];
  let currentStep = 'asr';
  const setCurrentStep = (step, extra = {}) => {
    currentStep = step;
    return setStep(jobId, step, extra);
  };
  try {
    await throwIfCancelled(jobId);
    // Originals stay in storage until the transcript is durably handed off.
    const transcodeResult = await transcodeForAsr(job, jobId, setCurrentStep);
    if (transcodeResult) {
      job = { ...job, audioFiles: transcodeResult.files, audioKey: null };
      transcodeOriginalKeys = transcodeResult.originalKeys;
      // Persist the replacement keys so a retry skips re-transcoding and
      // the orphan sweeper tracks the objects actually in use.
      await updateJob(jobId, {
        audioFiles: transcodeResult.files,
        audioKey: null,
      });
    }

    // Storage keys of already-submitted async ASR tasks — resume polling
    // them instead of re-submitting (retry after poll timeout / restart).
    const priorTaskIds = Array.isArray(job.asrTaskIds) ? job.asrTaskIds : [];

    if (isMultiAudioJob(job)) {
      currentStep = 'asr';
      await updateJob(jobId, {
        status: 'processing',
        step: 'asr',
        startedAt: job.startedAt || new Date(),
        error: null,
      });
      const multi = await transcribeAudioFiles(jobId, job.audioFiles, {
        priorTaskIds,
      });
      rawTranscript = multi.text;

      if (multi.originalKeys.length) {
        transcodeOriginalKeys.push(...multi.originalKeys);
        job = { ...job, audioFiles: multi.effectiveFiles };
      }
    } else {
      currentStep = 'asr';
      await updateJob(jobId, {
        status: 'processing',
        step: 'asr',
        startedAt: job.startedAt || new Date(),
        error: null,
      });
      const asrResult = await runAsrWithResume(jobId, {
        resumeTaskId: job.asrTaskId || null,
        file: {
          key: job.audioKey,
          name: job.audioName,
          size: totalAudioSize(job),
          type: 'audio/unknown',
          index: 0,
        },
        onTaskId: (taskId, key, size) =>
          updateJob(jobId, { asrTaskId: taskId, audioKey: key, audioSize: size }),
      });
      rawTranscript = asrResult.text;

      if (asrResult.originalKeys.length) {
        transcodeOriginalKeys.push(...asrResult.originalKeys);
        job = {
          ...job,
          audioKey: asrResult.effectiveFile.key,
          audioSize: asrResult.effectiveFile.size,
        };
      }
    }

    await throwIfCancelled(jobId);
    if (!rawTranscript?.trim()) throw new Error('ASR returned an empty transcript');
    const handoff = await updateProcessingMeetingJob(jobId, {
      rawTranscript,
      asrChars: rawTranscript.length,
      audioKey: job.audioKey,
      audioSize: job.audioSize,
      audioFiles: job.audioFiles ?? undefined,
      status: 'queued',
      step: 'notes_queued',
    });
    if (handoff.count && transcodeOriginalKeys.length) {
      const supplementary = new Set(supplementaryStorageKeys(job));
      await safeDeleteStorageKeys(
        transcodeOriginalKeys.filter((key) => !supplementary.has(key)),
        jobId,
      );
    }
  } catch (error) {
    if (!error.cancelled) {
      await safeUpdateJob(jobId, {
        status: 'failed',
        step: 'failed',
        error: `${currentStep}: ${errorMessage(error)}`,
        finishedAt: new Date(),
      });
    }
    throw error;
  }
}

async function runMeetingJob(jobId) {
  const job = await findMeetingJob(jobId);
  if (!job) throw new Error(`Meeting job not found: ${jobId}`);
  let priorPass1 = null;
  if (job.pass1Json) {
    try {
      const parsed = JSON.parse(job.pass1Json);
      if (typeof parsed?.cleanedTranscript === 'string' && parsed.cleanedTranscript.trim()) {
        priorPass1 = parsed;
      }
    } catch {
      priorPass1 = null;
    }
  }
  if (!priorPass1?.cleanedTranscript && !job.rawTranscript) {
    throw new Error(`Meeting job ${jobId} is missing a transcript`);
  }

  let outputPath = null;
  let currentStep = 'queued';
  const setCurrentStep = (step, extra = {}) => {
    currentStep = step;
    return setStep(jobId, step, extra);
  };

  try {
    await throwIfCancelled(jobId);
    const vaultContext = await loadMeetingVaultContext();
    let rawTranscript;
    let sourceName;
    let pass1;

    if (priorPass1?.cleanedTranscript) {
      // Retry after a restart/requeue with the clean pass already persisted:
      // skip transcode + ASR + clean entirely and go straight to formatting.
      pass1 = priorPass1;
      sourceName = priorPass1.sourceName || job.audioName;
      currentStep = 'format';
      await updateJob(jobId, {
        status: 'processing',
        step: 'format',
        startedAt: job.startedAt || new Date(),
        error: null,
      });
      console.log('[meeting-pipeline] reusing persisted pass1 (skipping ASR)', {
        jobId,
        transcriptChars: pass1.cleanedTranscript.length,
      });
    } else {
      rawTranscript = job.rawTranscript;
      if (!rawTranscript)
        throw new Error(`Meeting job ${jobId} is missing transcript`);
      sourceName = isMultiAudioJob(job)
        ? job.audioFiles.map((file) => file.name).join(', ')
        : job.audioName;
      await setCurrentStep('clean', { asrChars: rawTranscript.length });
      pass1 = await runPass1Clean(rawTranscript, sourceName, {
        uploadDate: job.createdAt,
        vaultContext,
        onProgress: async (step) => {
          await throwIfCancelled(jobId);
          await setCurrentStep(step);
        },
        participantsContext: buildParticipantsContext(
          job.participantsText,
          vaultContext,
        ),
      });

      // Persist the clean-pass output so any later retry skips ASR + clean.
      await safeUpdateJob(jobId, {
        pass1Json: JSON.stringify({
          metadata: pass1.metadata,
          cleanedTranscript: pass1.cleanedTranscript,
          sourceName,
        }),
      });
    }

    const supplementaryExtracted = await parseSupplementaryFiles(
      jobId,
      job.supplementaryFiles,
    );
    const supplementaryContext = buildSupplementaryContext(
      supplementaryExtracted,
    );
    const participantsContext = buildParticipantsContext(
      job.participantsText,
      vaultContext,
    );

    await throwIfCancelled(jobId);

    const { analysis, contract } = await formatMeeting({
      pass1, vaultContext, supplementaryContext, participantsContext,
      rawTranscript: job.rawTranscript,
      savedAnalysis: job.analysisJson,
    }, {
      id: jobId,
      progress: setCurrentStep,
      createSignal: () => createCancellableSignal(jobId),
      saveSessionMetadata: (data) => safeUpdateJob(jobId, data),
      checkpoint: (value) => updateJob(jobId, { analysisJson: JSON.stringify(value) }),
    });

    await throwIfCancelled(jobId);
    outputPath = await uniqueMeetingPath(pass1.metadata.filename);
    const meetingBasename = path.basename(outputPath, '.md');
    const meetingContext = buildMeetingContext({
      metadata: pass1.metadata,
      cleanedTranscript: pass1.cleanedTranscript,
      summaryEn: contract.summary_en,
      vaultContext,
      analysis,
      participantsText: job.participantsText,
    });

    let taskLinks = null;
    await setCurrentStep('tasks');
    try {
      const taskInputs = contractActionItemsToTaskInputs(contract.action_items, vaultContext);
      await throwIfCancelled(jobId);
      taskLinks = await createProposedTaskNotes({
        tasks: taskInputs,
        meetingBasename,
        project: meetingContext.project,
        area: meetingContext.area,
        meetingType: pass1.metadata.type,
        attendees: meetingContext.attendees,
      });
    } catch (error) {
      if (error.cancelled) throw error;
      console.error('[meeting-pipeline] task creation failed', jobId, error);
      taskLinks = null;
    }

    await throwIfCancelled(jobId);
    await setCurrentStep('assemble');
    const markdown = runPass4Assemble({
      metadata: pass1.metadata,
      cleanedTranscript: pass1.cleanedTranscript,
      vaultContext,
      taskLinks,
      contract,
      analysis,
      participantsText: job.participantsText,
    });

    await throwIfCancelled(jobId);
    await setCurrentStep('write');
    await writeNote(outputPath, markdown);
    triggerGbrainSync('meeting-note');

    await updateJob(jobId, {
      status: 'done',
      step: 'done',
      outputPath,
      finishedAt: new Date(),
    });

    // Note is on disk: the remaining source objects are no longer needed.
    await safeDeleteAudioStorage(job, jobId);
    await safeDeleteSupplementaryStorage(job, jobId);

    // Enqueue a link-lint pass once the note is written + indexed. Best-effort:
    // never let a lint failure affect the completed job.
    enqueueMeetingLintByFilepath(outputPath).catch((error) => {
      console.error(
        '[meeting-pipeline] link-lint enqueue failed',
        jobId,
        error,
      );
    });

    // Apply meeting_analysis_v1 entity updates (mode-gated; off by default).
    enqueueEntityUpdates({
      id: jobId,
      analysisJson: JSON.stringify(analysis),
      outputPath,
    });

    return { outputPath };
  } catch (error) {
    if (!error.cancelled) {
      await safeUpdateJob(jobId, {
        status: 'failed',
        step: 'failed',
        error: `${currentStep}: ${errorMessage(error)}`,
        finishedAt: new Date(),
      });
    }
    throw error;
  }
}

const drainQueuedMeetingJobs = createMeetingQueueWorker({
  claim: claimQueuedMeetingJob,
  run: { asr: runAsrMeetingJob, notes: runMeetingJob },
  onError: (error, stage, id) => {
    if (!error.cancelled) console.error('[meeting-pipeline] queue failed', stage, id, error);
  },
});

export function startMeetingJobWorker() {
  if (workerStarted) return;
  workerStarted = true;
  setInterval(enqueueMeetingJob, 10000).unref?.();
  enqueueMeetingJob();
}

export function enqueueMeetingJob() {
  setImmediate(drainQueuedMeetingJobs);
}

/**
 * Delete audio objects for failed/cancelled jobs older than the cutoff.
 * Idempotent: if the object is already gone, the delete call is a no-op.
 * Best-effort: never throws; logs failures for later cleanup.
 */
export async function sweepOrphanedMeetingAudio(
  olderThanMs = 24 * 60 * 60 * 1000,
) {
  try {
    const jobs = await listOrphanedAudioJobs(olderThanMs);
    if (!jobs.length) return { deleted: 0, errors: 0 };

    let deleted = 0;
    let errors = 0;
    for (const job of jobs) {
      try {
        await safeDeleteJobStorage(job, job.id);
        deleted += 1;
      } catch (error) {
        errors += 1;
        console.error(
          '[meeting-pipeline] orphan sweep failed to delete audio',
          job.id,
          error,
        );
      }
    }
    console.log(
      `[meeting-pipeline] orphan audio sweep complete: ${deleted} deleted, ${errors} errors, ${jobs.length} jobs inspected`,
    );
    return { deleted, errors };
  } catch (error) {
    console.error('[meeting-pipeline] orphan audio sweep failed', error);
    return { deleted: 0, errors: 1 };
  }
}

export function startOrphanAudioSweeper(intervalMs = 24 * 60 * 60 * 1000) {
  setInterval(() => {
    sweepOrphanedMeetingAudio().catch((error) => {
      console.error('[meeting-pipeline] scheduled orphan sweep failed', error);
    });
  }, intervalMs).unref?.();
  // Run once at startup after a short delay.
  setTimeout(() => {
    sweepOrphanedMeetingAudio().catch((error) => {
      console.error('[meeting-pipeline] startup orphan sweep failed', error);
    });
  }, 60 * 1000).unref?.();
}

export function recoverStaleUploadJobs() {
  return sweepStaleUploads(enqueueMeetingJob);
}

export function startStaleUploadSweeper(intervalMs = 10 * 60 * 1000) {
  setInterval(() => {
    recoverStaleUploadJobs().catch((error) => {
      console.error(
        '[meeting-upload] scheduled stale upload sweep failed',
        error,
      );
    });
  }, intervalMs).unref?.();
  // Run once at startup after a short delay.
  setTimeout(() => {
    recoverStaleUploadJobs().catch((error) => {
      console.error(
        '[meeting-upload] startup stale upload sweep failed',
        error,
      );
    });
  }, 90 * 1000).unref?.();
}
