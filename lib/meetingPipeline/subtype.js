/**
 * Meeting subtype via TypeSafe Jev.
 *
 * The metadata LLM still extracts topic, attendees, project, and area, and
 * still proposes a type. This module may replace that type. Set
 * MEETING_SUBTYPE_ENGINE=llm to keep the metadata model's type and skip Jev.
 */
import { MEETING_TYPES } from '../domain.js';

const JEV_URL = 'https://api.typesafe.ai/v1/systemone';
const JEV_MODEL = 'jev-1.14.0';
const STATE_CHARS = 3000;
const MIN_CONFIDENCE = 0.6;

const CRITERIA = {
  Leadership: 'Leadership team, directors, school strategy.',
  Hiring: 'Recruiting, interviews, offers, staffing.',
  Admissions: 'Student admissions and applications.',
  Curriculum: 'Courses, teaching, academic program, primers.',
  'Program Ops': 'Day-to-day school operations.',
  'Student Mentoring': 'Advising a student on progress, choices, habits or goals, including informal project coaching.',
  'Student Project Review': 'A student presents an artifact or research investigation and reviewers question its method, evidence, results or revisions.',
  Partnership: 'External partners, vendors, collaborations.',
  'Parent Comms': 'Parents and parent meetings.',
  uncertain: 'The transcript does not say which of these it is.',
};

function filenameFor(metadata) {
  const type = String(metadata.type || 'Program Ops')
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return `${metadata.date} - ${type} - ${metadata.topic}.md`;
}

/**
 * Ask Jev which meeting subtype a transcript is.
 * @returns {Promise<{choice: string|null, confidence: number|null, model: string|null, reason: string}>}
 */
export async function classifyMeetingSubtype(transcript, { fetchImpl = globalThis.fetch } = {}) {
  const key = process.env.TYPESAFE;
  if (!key) {
    return { choice: null, confidence: null, model: null, reason: 'missing-key' };
  }

  const state = String(transcript || '').slice(0, STATE_CHARS) || '(empty transcript)';
  const body = JSON.stringify({
    model: JEV_MODEL,
    state,
    questions: {
      subtype: {
        type: 'choice',
        instructions:
          'What kind of school meeting is this transcript from? Choose uncertain when the excerpt does not say.',
        criteria: CRITERIA,
      },
    },
  });

  let lastStatus = 0;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await fetchImpl(JEV_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
        },
        body,
        signal: AbortSignal.timeout(20000),
      });
      lastStatus = response.status;
      if (response.status === 429 || response.status >= 500) {
        if (attempt === 0) continue;
        return { choice: null, confidence: null, model: null, reason: 'http' };
      }
      if (!response.ok) {
        return { choice: null, confidence: null, model: null, reason: 'http' };
      }
      const payload = await response.json();
      const answer = payload?.answers?.subtype || {};
      return {
        choice: typeof answer.choice === 'string' ? answer.choice : null,
        confidence: typeof answer.confidence === 'number' ? answer.confidence : null,
        model: typeof payload?.model === 'string' ? payload.model : null,
        reason: 'ok',
      };
    } catch {
      if (attempt === 0) continue;
      return { choice: null, confidence: null, model: null, reason: 'error' };
    }
  }
  return { choice: null, confidence: null, model: null, reason: lastStatus ? 'http' : 'error' };
}

/**
 * Replace pass1.metadata.type with a Jev subtype when the answer is confident.
 * The metadata model's type is kept on every failure and when
 * MEETING_SUBTYPE_ENGINE=llm.
 */
export async function applyJevSubtype(pass1, deps = {}) {
  if (!pass1?.metadata) return pass1;
  const llmType = pass1.metadata.type;

  // MEETING_SUBTYPE_ENGINE=llm restores the pre-Jev subtype.
  if (process.env.MEETING_SUBTYPE_ENGINE === 'llm') {
    pass1.metadata.subtypeSource = 'llm';
    console.log('[meeting-subtype]', { source: 'llm', type: llmType, confidence: null });
    return pass1;
  }

  const result = await classifyMeetingSubtype(pass1.cleanedTranscript, deps);
  const accepted =
    MEETING_TYPES.includes(result.choice) && (result.confidence ?? 0) >= MIN_CONFIDENCE;

  if (accepted) {
    pass1.metadata.type = result.choice;
    pass1.metadata.filename = filenameFor(pass1.metadata);
    pass1.metadata.subtypeSource = 'jev';
  } else {
    pass1.metadata.type = llmType;
    pass1.metadata.subtypeSource = 'llm-fallback';
  }
  pass1.metadata.subtypeConfidence = result.confidence;

  console.log('[meeting-subtype]', {
    source: pass1.metadata.subtypeSource,
    type: pass1.metadata.type,
    confidence: result.confidence,
    model: result.model,
  });
  return pass1;
}
