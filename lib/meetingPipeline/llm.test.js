import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';

// Resilience tests for the meeting LLM fetch layer (lib/meetingPipeline/llm.js).
// Providers occasionally return HTTP 200 with empty content (reasoning-only
// output the adapter does not surface — observed with musespark-1.3 on
// 2026-09-13 and 2026-09-15, killing whole meeting jobs). These tests verify
// the retry/fallback behavior with a stubbed fetch; nothing hits a real LLM.

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://stub';
process.env.VAULT_PATH = process.env.VAULT_PATH || '/tmp/vault';
process.env.NEXT_RUNTIME = process.env.NEXT_RUNTIME || 'nodejs';
process.env.MEETING_S3_ENDPOINT =
  process.env.MEETING_S3_ENDPOINT || 'http://localhost:9000';
process.env.MEETING_S3_PUBLIC_BASE =
  process.env.MEETING_S3_PUBLIC_BASE || 'http://localhost:9000';
process.env.QWEN_FILETRANS_BASE_URL =
  process.env.QWEN_FILETRANS_BASE_URL || 'http://localhost';
process.env.MEETING_LLM_API_KEY = process.env.MEETING_LLM_API_KEY || 'test-key';
// Read at config import time — must be set before llm.js/config.js load.
process.env.MEETING_LLM_REASONING_EFFORT =
  process.env.MEETING_LLM_REASONING_EFFORT || 'low';

const { complete, completeLight } = await import('./llm.js');
const { isRetryableCleanError } = await import('./passes.js');
const { invalidateSettingsCache } = await import('@/lib/settings/resolve');

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('complete() empty-content resilience', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('retries a 200 with empty content and returns the next valid response', async () => {
    let attempt = 0;
    globalThis.fetch = async () => {
      attempt += 1;
      if (attempt === 1) {
        // The pathology under test: 200 OK, finish_reason=stop, no content.
        return jsonResponse({
          choices: [{ message: { content: '' }, finish_reason: 'stop' }],
        });
      }
      return jsonResponse({
        choices: [
          { message: { content: 'cleaned chunk' }, finish_reason: 'stop' },
        ],
      });
    };

    const text = await complete({
      system: 's',
      user: 'u',
      provider: 'openai',
      model: 'm',
      maxTokens: 10,
    });

    assert.equal(text, 'cleaned chunk');
    assert.equal(attempt, 2);
  });

  it('exhausts retries and preserves the missing-content diagnosis', async () => {
    let attempt = 0;
    globalThis.fetch = async () => {
      attempt += 1;
      return jsonResponse({
        choices: [{ message: { content: '' }, finish_reason: 'stop' }],
      });
    };

    await assert.rejects(
      () =>
        complete({
          system: 's',
          user: 'u',
          provider: 'openai',
          model: 'm',
          maxTokens: 10,
        }),
      /missing message content/,
    );
    assert.equal(attempt, 4);
  });
});

describe('reasoning_effort + budget escalation', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function parseBody(opts) {
    return JSON.parse(opts.body);
  }

  it('sends reasoning_effort from MEETING_LLM_REASONING_EFFORT', async () => {
    let body = null;
    globalThis.fetch = async (_url, opts) => {
      body = parseBody(opts);
      return jsonResponse({
        choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
      });
    };

    await complete({
      system: 's',
      user: 'u',
      provider: 'openai',
      model: 'm',
      maxTokens: 10,
    });

    assert.equal(body.reasoning_effort, 'low');
  });

  it('doubles max_tokens when reasoning burns the budget (finish_reason=length)', async () => {
    const bodies = [];
    globalThis.fetch = async (_url, opts) => {
      bodies.push(parseBody(opts));
      if (bodies.length === 1) {
        return jsonResponse({
          choices: [
            {
              message: { content: '', reasoning_content: 'thinking…' },
              finish_reason: 'length',
            },
          ],
        });
      }
      return jsonResponse({
        choices: [{ message: { content: 'recovered' }, finish_reason: 'stop' }],
      });
    };

    const text = await complete({
      system: 's',
      user: 'u',
      provider: 'openai',
      model: 'm',
      maxTokens: 10,
    });

    assert.equal(text, 'recovered');
    assert.equal(bodies.length, 2);
    assert.equal(bodies[0].max_tokens, 10);
    assert.equal(bodies[1].max_tokens, 20);
  });

  it('escalates on reasoning-only empty content even at finish_reason=stop', async () => {
    const bodies = [];
    globalThis.fetch = async (_url, opts) => {
      bodies.push(parseBody(opts));
      if (bodies.length === 1) {
        return jsonResponse({
          choices: [
            {
              message: { content: '', reasoning_content: 'long thinking' },
              finish_reason: 'stop',
            },
          ],
        });
      }
      return jsonResponse({
        choices: [{ message: { content: 'recovered' }, finish_reason: 'stop' }],
      });
    };

    const text = await complete({
      system: 's',
      user: 'u',
      provider: 'openai',
      model: 'm',
      maxTokens: 10,
    });

    assert.equal(text, 'recovered');
    assert.equal(bodies[1].max_tokens, 20);
  });

  it('does NOT escalate on plain empty content (stop, no reasoning)', async () => {
    const bodies = [];
    globalThis.fetch = async (_url, opts) => {
      bodies.push(parseBody(opts));
      if (bodies.length === 1) {
        return jsonResponse({
          choices: [{ message: { content: '' }, finish_reason: 'stop' }],
        });
      }
      return jsonResponse({
        choices: [{ message: { content: 'cleaned chunk' }, finish_reason: 'stop' }],
      });
    };

    await complete({
      system: 's',
      user: 'u',
      provider: 'openai',
      model: 'm',
      maxTokens: 10,
    });

    assert.equal(bodies[0].max_tokens, 10);
    assert.equal(bodies[1].max_tokens, 10);
  });

  it('escalates up to the ceiling across all attempts, then preserves the diagnosis', async () => {
    const bodies = [];
    globalThis.fetch = async (_url, opts) => {
      bodies.push(parseBody(opts));
      return jsonResponse({
        choices: [
          {
            message: { content: '', reasoning_content: 'thinking…' },
            finish_reason: 'length',
          },
        ],
      });
    };

    await assert.rejects(
      () =>
        complete({
          system: 's',
          user: 'u',
          provider: 'openai',
          model: 'm',
          maxTokens: 10,
        }),
      // Reasoning-only pathology surfaces its own diagnosis (not the generic
      // "missing message content" text).
      /reasoning only with no answer content/,
    );
    assert.equal(bodies.length, 4);
    assert.deepEqual(
      bodies.map((b) => b.max_tokens),
      [10, 20, 40, 80],
    );
  });
});

describe('isRetryableCleanError', () => {
  it('treats empty-content responses as retryable so the fallback ladder engages', () => {
    assert.equal(
      isRetryableCleanError(
        new Error(
          'chunk 1/3: LLM response missing message content (finish_reason=stop)',
        ),
      ),
      true,
    );
  });

  it('still treats ordinary output errors as non-retryable', () => {
    assert.equal(
      isRetryableCleanError(new Error('chunk 1/3: some other failure')),
      false,
    );
  });
});

describe('completeLight tier precedence', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    delete globalThis.__prisma;
    invalidateSettingsCache();
  });

  async function stubDb({ tierOverride, settings }) {
    globalThis.__prisma = {
      llmTier: {
        findUnique: async ({ where }) =>
          tierOverride && where.tier === 'fast' ? tierOverride : null,
      },
      appSetting: {
        findUnique: async ({ where }) =>
          settings[where.key] !== undefined
            ? { key: where.key, value: settings[where.key] }
            : null,
      },
    };
    invalidateSettingsCache();
  }

  function captureRequest() {
    const captured = {};
    globalThis.fetch = async (url, opts) => {
      captured.url = String(url);
      captured.model = JSON.parse(opts.body).model;
      return jsonResponse({
        choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
      });
    };
    return captured;
  }

  it('fast-tier override wins over the AI connection settings', async () => {
    await stubDb({
      tierOverride: {
        model: 'override-model',
        baseUrl: 'http://override.example',
      },
      settings: {
        'llm.baseUrl': 'http://conn.example',
        'llm.model': 'conn-model',
        'llm.apiKey': 'conn-key',
      },
    });
    const captured = captureRequest();
    await completeLight({ system: 's', user: 'u', maxTokens: 10 });
    assert.equal(captured.url, 'http://override.example/chat/completions');
    assert.equal(captured.model, 'override-model');
  });

  it('uses the AI connection settings when no override exists', async () => {
    await stubDb({
      tierOverride: null,
      settings: {
        'llm.baseUrl': 'http://conn.example',
        'llm.model': 'conn-model',
        'llm.apiKey': 'conn-key',
      },
    });
    const captured = captureRequest();
    await completeLight({ system: 's', user: 'u', maxTokens: 10 });
    assert.equal(captured.url, 'http://conn.example/chat/completions');
    assert.equal(captured.model, 'conn-model');
  });
});
