import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHermesRuntime } from './hermesRuntime.js';

const ORIGINAL_FETCH = globalThis.fetch;

class FakeGateway {
  constructor() {
    this.state = 'idle';
    this.requests = [];
    this.connectAuths = [];
    this.closeCount = 0;
    this.lastClose = null;
  }

  get connectionState() {
    return this.state;
  }

  onState(handler) {
    handler(this.state);
    return () => {};
  }

  onAny() {
    return () => {};
  }

  onServerRequest(handler) {
    this.serverRequestHandler = handler;
    return () => {
      if (this.serverRequestHandler === handler) this.serverRequestHandler = null;
    };
  }

  answerServerRequest(id, result) {
    this.answers = this.answers || [];
    this.answers.push({ id, result });
    return this.state === 'open';
  }

  async connectWithToken(auth) {
    this.connectAuths.push(auth);
    this.state = 'open';
  }

  close() {
    this.closeCount += 1;
    this.state = 'closed';
  }

  request(method, params) {
    if (this.state !== 'open') {
      return Promise.reject(new Error('gateway not connected'));
    }
    this.requests.push({ method, params });
    return Promise.resolve({ echo: { method, params } });
  }
}

function makeHarness(runtimeOptions = {}) {
  const gateways = [];
  const bootstrapFetches = [];
  let clearedCount = 0;
  const runtime = createHermesRuntime({
    profile: 'builder',
    ...runtimeOptions,
    gatewayFactory: () => {
      const gateway = new FakeGateway();
      gateways.push(gateway);
      return gateway;
    },
    bootstrapProvider:
      runtimeOptions.bootstrapProvider ||
      {
        fetch: async (opts) => {
          bootstrapFetches.push(opts);
          return { token: 'tok-1', basePath: '/hermes' };
        },
        clear: () => {
          clearedCount += 1;
        },
      },
  });
  return {
    runtime,
    gateways,
    bootstrapFetches,
    cleared: () => clearedCount,
  };
}

async function connected(harness) {
  await harness.runtime.connect();
  return harness.gateways[0];
}

it('scopes native roster through the runtime profile', async () => {
  const harness = makeHarness();
  const gateway = await connected(harness);
  await harness.runtime.activity.roster();
  assert.deepEqual(gateway.requests.at(-1), { method: 'subagent.roster', params: { profile: 'builder' } });
});

describe('createHermesRuntime descriptor', () => {
  it('describes the profile as a runtime property', () => {
    const { runtime } = makeHarness();
    assert.deepEqual(runtime.descriptor, {
      id: 'hermes:builder',
      provider: 'hermes',
      profile: 'builder',
    });
  });

  it('falls back to the default descriptor without a profile', () => {
    const runtime = createHermesRuntime({
      gatewayFactory: () => new FakeGateway(),
      bootstrapProvider: { fetch: async () => ({ token: 't', basePath: '/hermes' }) },
    });
    assert.equal(runtime.descriptor.id, 'hermes');
    assert.equal(runtime.descriptor.profile, undefined);
    assert.equal(runtime.descriptor.provider, 'hermes');
  });

  it('exposes a basePath override as the endpoint', async () => {
    const harness = makeHarness({ basePath: '/alt-hermes' });
    const gateway = await connected(harness);
    assert.equal(harness.runtime.descriptor.endpoint, '/alt-hermes');
    assert.equal(gateway.connectAuths[0].basePath, '/alt-hermes');
  });
});

describe('connection lifecycle', () => {
  it('clears and force-refetches bootstrap, then connects with the token', async () => {
    const harness = makeHarness();
    assert.equal(harness.runtime.connectionState, 'idle');
    await harness.runtime.connect();
    assert.deepEqual(harness.bootstrapFetches, [{ force: true }]);
    assert.equal(harness.cleared(), 1);
    assert.deepEqual(harness.gateways[0].connectAuths, [
      { token: 'tok-1', basePath: '/hermes' },
    ]);
    assert.equal(harness.runtime.connectionState, 'open');
  });

  it('is a no-op when already open (no extra bootstrap fetches)', async () => {
    const harness = makeHarness();
    await harness.runtime.connect();
    await harness.runtime.connect();
    assert.equal(harness.bootstrapFetches.length, 1);
    assert.equal(harness.gateways.length, 1);
  });

  it('disconnect closes the gateway', async () => {
    const harness = makeHarness();
    await harness.runtime.connect();
    harness.runtime.disconnect();
    assert.equal(harness.gateways[0].closeCount, 1);
  });

  it('formats close diagnostics from the gateway', async () => {
    const harness = makeHarness();
    await harness.runtime.connect();
    harness.gateways[0].lastCloseInfo = { code: 1006, reason: 'abnormal closure' };
    assert.equal(
      harness.runtime.lastCloseDiagnostic(),
      '1006: abnormal closure',
    );
  });

  it('exposes subscription methods consumers rely on', () => {
    const harness = makeHarness();
    assert.equal(typeof harness.runtime.onConnectionState, 'function');
    assert.equal(typeof harness.runtime.onEvent, 'function');
    assert.equal(typeof harness.runtime.onServerRequest, 'function');
    assert.equal(typeof harness.runtime.answerServerRequest, 'function');
    assert.equal(harness.runtime.onState, undefined);
  });

  it('onServerRequest subscribes through to the gateway', async () => {
    const harness = makeHarness();
    const gateway = await connected(harness);
    const unsubscribe = harness.runtime.onServerRequest(() => undefined);
    assert.equal(typeof gateway.serverRequestHandler, 'function');
    assert.equal(typeof unsubscribe, 'function');
    unsubscribe();
    assert.equal(gateway.serverRequestHandler, null);
  });

  it('answerServerRequest forwards the result to the gateway', async () => {
    const harness = makeHarness();
    const gateway = await connected(harness);
    assert.equal(harness.runtime.answerServerRequest('srq-a1', { choice: 'once' }), true);
    assert.deepEqual(gateway.answers, [{ id: 'srq-a1', result: { choice: 'once' } }]);
  });

  it('onConnectionState subscribes through to the gateway state stream', () => {
    const harness = makeHarness();
    const seen = [];
    const off = harness.runtime.onConnectionState((state) => seen.push(state));
    assert.deepEqual(seen, ['idle']);
    assert.equal(typeof off, 'function');
    assert.equal(harness.gateways.length, 1);
  });

  it('rejects RPCs made before connecting', async () => {
    const harness = makeHarness();
    await assert.rejects(
      () => harness.runtime.prompt.submit('live-1', 'hi'),
      /gateway not connected/,
    );
  });
});

describe('session/prompt RPC mappings', () => {
  const cases = [
    {
      name: 'sessions.create defaults the workdash source and injects profile',
      call: (rt) => rt.sessions.create(),
      method: 'session.create',
      params: { source: 'workdash', profile: 'builder' },
    },
    {
      name: 'sessions.create forwards a custom source',
      call: (rt) => rt.sessions.create({ source: 'projects' }),
      method: 'session.create',
      params: { source: 'projects', profile: 'builder' },
    },
    {
      name: 'sessions.create pins a per-session model/provider override',
      call: (rt) =>
        rt.sessions.create({ model: 'claude-sonnet-4', provider: 'anthropic' }),
      method: 'session.create',
      params: {
        source: 'workdash',
        model: 'claude-sonnet-4',
        provider: 'anthropic',
        profile: 'builder',
      },
    },
    {
      name: 'sessions.create omits provider when only a model is given',
      call: (rt) => rt.sessions.create({ model: 'qwen3.8-flash' }),
      method: 'session.create',
      params: { source: 'workdash', model: 'qwen3.8-flash', profile: 'builder' },
    },
    {
      name: 'sessions.resume',
      call: (rt) => rt.sessions.resume('live-1'),
      method: 'session.resume',
      params: { session_id: 'live-1', profile: 'builder' },
    },
    {
      name: 'sessions.interrupt',
      call: (rt) => rt.sessions.interrupt('live-1'),
      method: 'session.interrupt',
      params: { session_id: 'live-1', profile: 'builder' },
    },
    {
      name: 'sessions.steer',
      call: (rt) => rt.sessions.steer('live-1', 'focus on the tests'),
      method: 'session.steer',
      params: {
        session_id: 'live-1',
        text: 'focus on the tests',
        profile: 'builder',
      },
    },
    {
      name: 'prompt.submit (session-bound, no profile param)',
      call: (rt) => rt.prompt.submit('live-1', 'hello'),
      method: 'prompt.submit',
      params: { session_id: 'live-1', text: 'hello' },
    },
    {
      name: 'prompt.attachImage',
      call: (rt) =>
        rt.prompt.attachImage('live-1', {
          content_base64: 'QUJD',
          filename: 'shot.png',
        }),
      method: 'image.attach_bytes',
      params: {
        session_id: 'live-1',
        content_base64: 'QUJD',
        filename: 'shot.png',
      },
    },
    {
      name: 'prompt.respondApproval',
      call: (rt) => rt.prompt.respondApproval('live-1', 'once'),
      method: 'approval.respond',
      params: { session_id: 'live-1', choice: 'once' },
    },
    {
      name: 'prompt.respondClarify',
      call: (rt) => rt.prompt.respondClarify('live-1', 'req-7', 'yes'),
      method: 'clarify.respond',
      params: { session_id: 'live-1', request_id: 'req-7', answer: 'yes' },
    },
    {
      name: 'prompt.respondSecret sudo uses password param',
      call: (rt) => rt.prompt.respondSecret('live-1', 'sudo', 'req-8', 'pw'),
      method: 'sudo.respond',
      params: { session_id: 'live-1', request_id: 'req-8', password: 'pw' },
    },
    {
      name: 'prompt.respondSecret secret uses value param',
      call: (rt) =>
        rt.prompt.respondSecret('live-1', 'secret', 'req-9', 'api-key'),
      method: 'secret.respond',
      params: { session_id: 'live-1', request_id: 'req-9', value: 'api-key' },
    },
    {
      name: 'commands.catalog',
      call: (rt) => rt.commands.catalog('live-1'),
      method: 'commands.catalog',
      params: { session_id: 'live-1', profile: 'builder' },
    },
    {
      name: 'MCP status uses the selected profile',
      call: rt => rt.commands.mcpStatus(),
      method: 'mcp.servers.status',
      params: { profile: 'builder' },
    },
    {
      name: 'MCP discovery probes the named server in the selected profile',
      call: rt => rt.commands.mcpTools('notes'),
      method: 'mcp.servers.test',
      params: { name: 'notes', profile: 'builder' },
    },
    {
      name: 'commands.resolve',
      call: (rt) => rt.commands.resolve('model'),
      method: 'command.resolve',
      params: { name: 'model', profile: 'builder' },
    },
    {
      name: 'commands.dispatch carries scoped name and argument',
      call: (rt) =>
        rt.commands.dispatch({
          sessionId: 'live-1',
          name: 'example',
          arg: 'hello',
        }),
      method: 'command.dispatch',
      params: {
        session_id: 'live-1',
        name: 'example',
        arg: 'hello',
        profile: 'builder',
      },
    },
    {
      name: 'commands.exec routes slash commands through slash.exec',
      call: (rt) =>
        rt.commands.exec({
          sessionId: 'live-1',
          command: '/model qwen3.6-flash --provider alibaba',
        }),
      method: 'slash.exec',
      params: {
        session_id: 'live-1',
        command: '/model qwen3.6-flash --provider alibaba',
      },
    },
    {
      name: 'models.options defaults refresh to false and injects profile',
      call: (rt) => rt.models.options(),
      method: 'model.options',
      params: { refresh: false, profile: 'builder' },
    },
    {
      name: 'models.options forwards refresh',
      call: (rt) => rt.models.options({ refresh: true }),
      method: 'model.options',
      params: { refresh: true, profile: 'builder' },
    },
    {
      name: 'profiles.list enumerates cross-profile (no profile param)',
      call: (rt) => rt.profiles.list(),
      method: 'profiles.list',
      params: {},
    },
  ];

  for (const testCase of cases) {
    it(testCase.name, async () => {
      const harness = makeHarness();
      await connected(harness);
      await testCase.call(harness.runtime);
      assert.deepEqual(harness.gateways[0].requests, [
        { method: testCase.method, params: testCase.params },
      ]);
    });
  }
});

describe('default-profile runtime omits the profile param', () => {
  async function connectDefault() {
    const gateways = [];
    const runtime = createHermesRuntime({
      gatewayFactory: () => {
        const gateway = new FakeGateway();
        gateways.push(gateway);
        return gateway;
      },
      bootstrapProvider: {
        fetch: async () => ({ token: 't', basePath: '/hermes' }),
        clear: () => {},
      },
    });
    await runtime.connect();
    return { runtime, gateway: gateways[0] };
  }

  it('sessions.create carries no profile for the default runtime', async () => {
    const { runtime, gateway } = await connectDefault();
    await runtime.sessions.create();
    assert.deepEqual(gateway.requests[0], {
      method: 'session.create',
      params: { source: 'workdash' },
    });
  });

  it('models.options carries no profile for the default runtime', async () => {
    const { runtime, gateway } = await connectDefault();
    await runtime.models.options();
    assert.deepEqual(gateway.requests[0], {
      method: 'model.options',
      params: { refresh: false },
    });
  });
});

describe('normalizeProfileRows', () => {
  it('maps a profiles.list payload to the picker shape', async () => {
    const { normalizeProfileRows } = await import('./hermesRuntime.js');
    const rows = normalizeProfileRows({
      profiles: [
        {
          name: 'default',
          is_default: true,
          model: 'qwen3.8-flash',
          provider: 'alibaba',
          display_name: '',
          description: '',
        },
        {
          name: 'coding',
          is_default: false,
          model: 'gpt-5.2-codex',
          provider: 'copilot',
          display_name: 'Coding',
          description: 'code work',
        },
      ],
    });
    assert.deepEqual(rows, [
      {
        name: 'default',
        displayName: 'default',
        isDefault: true,
        model: 'qwen3.8-flash',
        provider: 'alibaba',
        description: '',
      },
      {
        name: 'coding',
        displayName: 'Coding',
        isDefault: false,
        model: 'gpt-5.2-codex',
        provider: 'copilot',
        description: 'code work',
      },
    ]);
  });

  it('accepts a bare array and tolerates a missing payload', async () => {
    const { normalizeProfileRows } = await import('./hermesRuntime.js');
    assert.deepEqual(normalizeProfileRows([{ name: 'x' }]), [
      {
        name: 'x',
        displayName: 'x',
        isDefault: false,
        model: '',
        provider: '',
        description: '',
      },
    ]);
    assert.deepEqual(normalizeProfileRows(undefined), []);
    assert.deepEqual(normalizeProfileRows({}), []);
  });
});

describe('files wiring', () => {
  afterEach(() => {
    globalThis.fetch = ORIGINAL_FETCH;
  });

  it('builds authenticated download URLs through the bootstrap token', async () => {
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        token: 'tok-file',
        basePath: '/hermes',
        wsPath: '/hermes/api/ws',
        authRequired: false,
      }),
    });
    const { runtime } = makeHarness();
    const url = await runtime.files.downloadUrl('notes/todo.md');
    assert.equal(
      url,
      '/hermes/api/files/download?path=' +
        encodeURIComponent('notes/todo.md') +
        '&token=tok-file',
    );
  });
});


it('disconnect during bootstrap prevents a stale socket connection', async () => {
  let resolveBootstrap;
  let connections = 0;
  const runtime = createHermesRuntime({
    bootstrapProvider: { fetch: () => new Promise((resolve) => { resolveBootstrap = resolve; }) },
    gatewayFactory: () => ({ connectionState: 'idle', close() {}, async connectWithToken() { connections++; } }),
  });
  const pending = runtime.connect();
  runtime.disconnect();
  resolveBootstrap({ token: 'test', basePath: '/hermes' });
  await assert.rejects(pending, /cancelled/);
  assert.equal(connections, 0);
});

it('shares an in-flight connection and cancels its waiters on disconnect', async () => {
  let resolveBootstrap;
  let fetches = 0;
  let connections = 0;
  const runtime = createHermesRuntime({
    bootstrapProvider: { fetch: () => { fetches++; return new Promise(resolve => { resolveBootstrap = resolve; }); } },
    gatewayFactory: () => ({ connectionState: 'idle', close() {}, async connectWithToken() { connections++; } }),
  });
  const first = runtime.connect();
  const second = runtime.connect();
  assert.equal(first, second);
  assert.equal(fetches, 1);
  runtime.disconnect();
  await assert.rejects(first, /cancelled/);
  await assert.rejects(second, /cancelled/);
  resolveBootstrap({ token: 'test', basePath: '/hermes' });
  await Promise.resolve();
  assert.equal(connections, 0);
});

describe('turn-bound images and reasoning', () => {
  it('keeps staged picker RPC and requires a streaming receipt for pasted turns', async () => {
    const h = makeHarness();
    const gateway = await connected(h);
    await h.runtime.prompt.attachImage('session', { filename: 'picker.png', content_base64: 'eA==' });
    assert.equal(gateway.requests.at(-1).method, 'image.attach_bytes');
    const calls = [];
    gateway.request = async (method, params) => { calls.push({ method, params }); return { status: 'streaming' }; };
    await h.runtime.prompt.submitImages('session', 'hello', [{ filename: 'shot.png', content_base64: 'eA==' }]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'prompt.submit_images');
    gateway.request = async () => ({ status: 'accepted' });
    await assert.rejects(h.runtime.prompt.submitImages('session', 'hello', []), /acknowledgement is unknown/);
    gateway.request = async () => { const error = new Error('missing'); error.code = -32601; throw error; };
    await assert.rejects(h.runtime.prompt.submitImages('session', 'hello', []), /unavailable/);
    gateway.request = async () => { throw new Error('lost connection'); };
    await assert.rejects(h.runtime.prompt.submitImages('session', 'hello', []), /outcome is unknown/);
  });

  it('requires the exact reasoning acknowledgement and forwards explicit creation preference', async () => {
    const h = makeHarness();
    const gateway = await connected(h);
    await h.runtime.sessions.create({ reasoning_effort: 'high' });
    assert.equal(gateway.requests.at(-1).params.reasoning_effort, 'high');
    gateway.request = async () => ({ key: 'reasoning', value: 'low' });
    await assert.rejects(h.runtime.config.setReasoning('session', 'high'), /did not acknowledge/);
    gateway.request = async () => ({ key: 'reasoning', value: 'high' });
    await h.runtime.config.setReasoning('session', 'high');
  });
});

it('sends a history rewrite only when the bootstrap says the gateway was checked', async () => {
  const rewrite = { truncate_before_row_id: 3, confirm_truncate: true };
  for (const [historyRewrite, sent] of [[undefined, false], [false, false], ['true', false], [true, true]]) {
    const harness = makeHarness({ bootstrapProvider: { fetch: async () => ({ token: 't', basePath: '/hermes', historyRewrite }) } });
    const gateway = await connected(harness);
    assert.equal(harness.runtime.historyRewrite, sent);
    const outcome = harness.runtime.prompt.submit('live', 'again', rewrite);
    if (sent) await outcome;
    else await assert.rejects(outcome, /not enabled/);
    assert.equal(gateway.requests.length, sent ? 1 : 0);
    await harness.runtime.prompt.submit('live', 'plain', { queued: true });
    assert.equal(gateway.requests.length, sent ? 2 : 1);
  }
});
