import config from '@/lib/config';
import { getSetting } from '@/lib/settings/resolve';
import { contractFromAnalysis, loadReusableAnalysis } from './analysis';
import { createSession, abortSession, formatSessionTitle, runFormatAgent, runDirectFormatter } from './formatAgent';
import { share } from './opencodeClient';
import { runPassTranslateZh } from './passes';

async function formatWithOpenCode(input, job) {
  const { sessionID } = await createSession(formatSessionTitle(input.pass1), config.opencodeFormatterModel);
  await job.saveSessionMetadata({ opencodeSessionId: sessionID });
  const { signal, cleanup } = job.createSignal();
  let result;
  try {
    result = await runFormatAgent({ ...input, sessionID, signal });
  } finally {
    cleanup();
    if (signal.aborted) await abortSession(sessionID);
  }
  if (result.sessionID && result.sessionID !== sessionID) {
    await job.saveSessionMetadata({ opencodeSessionId: result.sessionID });
  }
  const url = await share(result.sessionID).catch(() => null);
  if (url) await job.saveSessionMetadata({ opencodeShareUrl: url });
  return result;
}

const formatters = {
  mode: () => getSetting('meetings.formatter'),
  openCode: formatWithOpenCode,
  direct: runDirectFormatter,
  translate: runPassTranslateZh,
};

export async function formatMeeting({ savedAnalysis, ...input }, job, formatter = formatters) {
  let analysis = loadReusableAnalysis(savedAnalysis, input.pass1.cleanedTranscript);
  let contract;
  if (!analysis) {
    if ((await formatter.mode()) === 'opencode') {
      await job.progress('format');
      try {
        ({ analysis, contract } = await formatter.openCode(input, job));
      } catch (error) {
        if (error.cancelled) throw error;
        console.error('[meeting-pipeline] opencode format failed, falling back to code', job.id, error);
      }
    }
    if (!analysis) {
      await job.progress('summary_en');
      analysis = await formatter.direct({ ...input, onProgress: job.progress });
    }
    // Retries and downstream effects must share the same analysis identity.
    await job.checkpoint(analysis);
  }
  if (!contract?.summary_zh) {
    await job.progress('summary_zh');
    const summaryZh = await formatter.translate(analysis.summary_en);
    contract = contractFromAnalysis(analysis, { summaryZh });
  }
  return { analysis, contract };
}
