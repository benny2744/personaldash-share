import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { applyJevSubtype } from './subtype.js';

function pass1(type = 'Program Ops') {
  return {
    metadata: {
      date: '2026-11-19',
      type,
      topic: 'Primer review',
      filename: `2026-11-19 - ${type} - Primer review.md`,
    },
    cleanedTranscript: 'We reviewed the AP curriculum primer and the teaching sequence.',
  };
}

function jevResponse(choice, confidence) {
  return new Response(
    JSON.stringify({
      model: 'jev-1.14.0',
      answers: { subtype: { type: 'choice', choice, confidence, probabilities: {} } },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

describe('applyJevSubtype', () => {
  const originalKey = process.env.TYPESAFE;
  const originalEngine = process.env.MEETING_SUBTYPE_ENGINE;

  afterEach(() => {
    if (originalKey === undefined) delete process.env.TYPESAFE;
    else process.env.TYPESAFE = originalKey;
    if (originalEngine === undefined) delete process.env.MEETING_SUBTYPE_ENGINE;
    else process.env.MEETING_SUBTYPE_ENGINE = originalEngine;
  });

  it('replaces the LLM type and the filename when Jev is confident', async () => {
    process.env.TYPESAFE = 'test-key';
    delete process.env.MEETING_SUBTYPE_ENGINE;
    const result = await applyJevSubtype(pass1(), {
      fetchImpl: async () => jevResponse('Curriculum', 0.91),
    });
    assert.equal(result.metadata.type, 'Curriculum');
    assert.equal(result.metadata.filename, '2026-11-19 - Curriculum - Primer review.md');
    assert.equal(result.metadata.subtypeSource, 'jev');
    assert.equal(result.metadata.subtypeConfidence, 0.91);
  });

  it('keeps the LLM type when Jev is uncertain', async () => {
    process.env.TYPESAFE = 'test-key';
    delete process.env.MEETING_SUBTYPE_ENGINE;
    const result = await applyJevSubtype(pass1('Hiring'), {
      fetchImpl: async () => jevResponse('uncertain', 0.88),
    });
    assert.equal(result.metadata.type, 'Hiring');
    assert.equal(result.metadata.filename, '2026-11-19 - Hiring - Primer review.md');
    assert.equal(result.metadata.subtypeSource, 'llm-fallback');
  });

  it('keeps the LLM type when confidence is below 0.6', async () => {
    process.env.TYPESAFE = 'test-key';
    delete process.env.MEETING_SUBTYPE_ENGINE;
    const result = await applyJevSubtype(pass1('Admissions'), {
      fetchImpl: async () => jevResponse('Curriculum', 0.41),
    });
    assert.equal(result.metadata.type, 'Admissions');
    assert.equal(result.metadata.subtypeSource, 'llm-fallback');
  });

  it('does not call the network when the engine is llm', async () => {
    process.env.MEETING_SUBTYPE_ENGINE = 'llm';
    process.env.TYPESAFE = 'test-key';
    const result = await applyJevSubtype(pass1('Leadership'), {
      fetchImpl: async () => {
        throw new Error('network should not be called');
      },
    });
    assert.equal(result.metadata.type, 'Leadership');
    assert.equal(result.metadata.subtypeSource, 'llm');
  });

  it('keeps the LLM type when the key is missing', async () => {
    delete process.env.TYPESAFE;
    delete process.env.MEETING_SUBTYPE_ENGINE;
    const result = await applyJevSubtype(pass1('Partnership'), {
      fetchImpl: async () => {
        throw new Error('network should not be called');
      },
    });
    assert.equal(result.metadata.type, 'Partnership');
    assert.equal(result.metadata.subtypeSource, 'llm-fallback');
  });
});
