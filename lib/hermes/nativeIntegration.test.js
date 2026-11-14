import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LAB_NATIVE_FILES,
  createNativeFileAdapters,
  nativeFilesConfig,
  prodNativeFiles,
} from './nativeFileLinks.js';
import { buildNativeMountOptions } from './nativeMount.js';
import {
  createNativeLifecycle,
  createNativeModuleLoader,
  nativeAssetUrl,
} from './nativeLoader.js';

const owner = '/hermes';
const labAdapters = createNativeFileAdapters(LAB_NATIVE_FILES);
const prodAdapters = createNativeFileAdapters(prodNativeFiles());

test('native mount options carry file adapters and the tier catalog', () => {
  const options = buildNativeMountOptions({
    initialSession: 'session-1',
    tiers: [{ tier: 'fast', model: 'qwen3.8-flash' }],
    sessionToken: 'tok-1',
  });
  assert.equal(options.gatewayBasePath, '/hermes');
  assert.equal(options.initialSession, 'session-1');
  assert.equal(options.sessionToken, 'tok-1');
  assert.equal(typeof options.adapters.resolveFileLink, 'function');
  assert.equal(typeof options.adapters.tokenizeFilePaths, 'function');
  assert.equal(typeof options.modelTiers.decorateModelOptions, 'function');
  assert.equal(typeof options.modelTiers.resolveSelection, 'function');
  assert.equal(typeof options.modelTiers.defaultModel, 'function');
  const decorated = options.modelTiers.decorateModelOptions({
    providers: [
      { slug: 'alibaba', name: 'Alibaba', models: ['qwen3.8-flash'] },
    ],
  });
  assert.equal(decorated.providers[0].models[0], 'tier:fast');
});

test('production adapters map live vault/exchange roots to dashboard endpoints', () => {
  const map = prodAdapters.resolveFileLink;
  assert.deepEqual(map('/home/user/brain/notes/Hello world.md', owner), {
    href: '/files?preview=notes%2FHello%20world.md',
    kind: 'vault-preview',
  });
  assert.deepEqual(map('file:///home/user/brain/docs/test.pdf', owner), {
    href: '/api/vault/download?path=docs%2Ftest.pdf',
    kind: 'vault-download',
  });
  assert.deepEqual(map('/home/user/exchange/outputs/story.md', owner), {
    href: '/files?exchange=outputs%2Fstory.md',
    kind: 'exchange-preview',
  });
  assert.deepEqual(map('/home/user/exchange/inbox/rows.csv', owner), {
    href: '/files?exchange=inbox%2Frows.csv',
    kind: 'exchange-preview',
  });
  assert.deepEqual(map('/home/user/exchange/out.zip', owner), {
    href: '/api/exchange/download?path=out.zip',
    kind: 'exchange-download',
  });
  for (const path of [
    '/home/user/brain2/a.md',
    '/etc/passwd',
    '/home/user/brain/../exchange/x.md',
    '/home/user/brain/%2e%2e/x.md',
    '/home/user/brain/%252e%252e/x.md',
    '/home/user/brain/.secret/x.md',
    '/home/user/brain/Secrets/x.md',
    '/home/user/brain/a.md?x',
    'file://host/home/user/brain/a.md',
    '/home/user/brain//a.md',
  ]) {
    assert.equal(map(path, owner), null, path);
  }
  assert.equal(map('/home/user/brain/a.md', '/other'), null);
  assert.equal(map('/home/user/brain/a.md'), null);
});

test('only approved Hermes plan files become new-tab preview destinations', () => {
  const map = prodAdapters.resolveFileLink;
  const path = '/home/user/.hermes/.hermes/plans/example plan.md';
  assert.deepEqual(map(path, owner), {
    href: `/files?hermes=${encodeURIComponent(path)}`,
    kind: 'hermes-plan',
  });
  assert.deepEqual(map('~/.hermes/.hermes/plans/example plan.md', owner), map(path, owner));
  assert.deepEqual(map('~/brain/notes/test.md', owner), map('/home/user/brain/notes/test.md', owner));
  for (const bad of [
    '/home/user/.hermes/.hermes/plans/.env',
    '/home/user/.hermes/.hermes/plans/.hidden/x.md',
    '/home/user/.hermes/.hermes/plans/Secrets/x.md',
    '/home/user/.hermes/.hermes/plans/../secret.md',
    '/home/user/.hermes/.hermes/plans/%2e%2e/secret.md',
    '/home/user/.hermes/.hermes/plans/a.pdf',
    '/home/user/.hermes/cache/scratch/a.md',
    '/home/user/.hermes/.hermes/plans2/a.md',
  ]) assert.equal(map(bad, owner), null, bad);
  assert.equal(labAdapters.resolveFileLink(path, owner), null);
  assert.equal(map(path, '/other'), null);
  assert.equal(prodAdapters.tokenizeFilePaths(`Saved to ${path}`, owner).find((item) => item.type === 'link')?.path, path);
});

test('lab adapters keep the isolated synthetic roots (docs/LAB.md)', () => {
  const map = labAdapters.resolveFileLink;
  assert.deepEqual(map('/lab/vault/notes/Hello world.md', owner), {
    href: '/files?preview=notes%2FHello%20world.md',
    kind: 'vault-preview',
  });
  assert.deepEqual(map('file:///lab/vault/docs/test.pdf', owner), {
    href: '/api/vault/download?path=docs%2Ftest.pdf',
    kind: 'vault-download',
  });
  assert.deepEqual(
    map(
      '/home/user/hermes-integration-lab/state/dashboard/exchange/out.zip',
      owner,
    ),
    { href: '/api/exchange/download?path=out.zip', kind: 'exchange-download' },
  );
  assert.deepEqual(map('/lab/exchange/outputs/story.md', owner), {
    href: '/files?exchange=outputs%2Fstory.md',
    kind: 'exchange-preview',
  });
  assert.deepEqual(map('/lab/exchange/inbox/rows.csv', owner), {
    href: '/files?exchange=inbox%2Frows.csv',
    kind: 'exchange-preview',
  });
  assert.equal(
    map('/home/user/brain/notes/a.md', owner),
    null,
    'lab adapters must not map live vault paths',
  );
  assert.equal(map('/lab/vault/a.md', '/other'), null);
  assert.equal(map('/lab/vault/a.md'), null);
  assert.deepEqual(nativeFilesConfig(true), LAB_NATIVE_FILES);
});

test('bare text tokenizer does not rewrite URLs or embedded paths', () => {
  const text =
    'See /home/user/brain/My note.md and https://example.com/home/user/brain/a.md or /other/home/user/brain/b.md';
  const segments = prodAdapters.tokenizeFilePaths(text, owner);
  assert.equal(segments.filter((s) => s.type === 'link').length, 1);
  assert.equal(
    segments.find((s) => s.type === 'link').href,
    '/files?preview=My%20note.md',
  );
  assert.equal(segments.map((s) => s.value).join(''), text);
});

test('manifest loader validates same-origin assets and caches import', async () => {
  let imports = 0;
  const load = createNativeModuleLoader({
    origin: 'https://lab.test',
    fetchManifest: async (path, options) => {
      assert.equal(path, '/hermes/native-chat-assets/manifest.json');
      assert.equal(options.cache, 'no-store');
      assert.equal(options.redirect, 'error');
      return {
        ok: true,
        json: async () => ({ entry: 'index.js', css: ['style.css'] }),
      };
    },
    importModule: async (url) => {
      imports++;
      assert.equal(url, 'https://lab.test/hermes/native-chat-assets/index.js');
      return { mountHermesChat() {} };
    },
  });
  assert.deepEqual((await load()).styleUrls, [
    'https://lab.test/hermes/native-chat-assets/style.css',
  ]);
  await load();
  assert.equal(imports, 1);
  for (const value of [
    'https://evil.test/hermes/native-chat-assets/a.js',
    '../bad.js',
    '%2e%2e/a.js',
    '/hermes/native-chat-assets/a.js?x',
    '//evil.test/a.js',
  ])
    assert.throws(() => nativeAssetUrl(value, 'https://lab.test'), value);
});

test('manifest content version busts stale stable entry and CSS URLs', async () => {
  let imported;
  const load = createNativeModuleLoader({
    origin: 'https://dash.test',
    fetchManifest: async (_path, options) => {
      assert.equal(options.cache, 'no-store');
      return {
        ok: true,
        json: async () => ({
          entry: 'native-chat.js',
          css: ['native-chat.css'],
          version: 'a1b2c3d4e5f60708',
        }),
      };
    },
    importModule: async (url) => {
      imported = url;
      return { mountHermesChat() {} };
    },
  });
  const result = await load();
  const suffix = '?v=a1b2c3d4e5f60708';
  assert.equal(
    imported,
    `https://dash.test/hermes/native-chat-assets/native-chat.js${suffix}`,
  );
  assert.deepEqual(result.styleUrls, [
    `https://dash.test/hermes/native-chat-assets/native-chat.css${suffix}`,
  ]);

  for (const version of ['bad/version', 'bad?version', 'x'.repeat(81), '']) {
    const invalid = createNativeModuleLoader({
      origin: 'https://dash.test',
      fetchManifest: async () => ({
        ok: true,
        json: async () => ({ entry: 'native-chat.js', version }),
      }),
      importModule: async () => ({ mountHermesChat() {} }),
    });
    await assert.rejects(invalid(), /Invalid native manifest version/);
  }
});

test('lifecycle serializes async mounts and disposes a cancelled mount', async () => {
  const events = [];
  let finishMount;
  const blocked = new Promise((resolve) => {
    finishMount = resolve;
  });
  let count = 0;
  const lifecycle = createNativeLifecycle(async () => ({
    styleUrls: [],
    mount: async () => {
      const id = ++count;
      events.push(`mount${id}`);
      if (id === 1) await blocked;
      return () => {
        events.push(`dispose${id}`);
      };
    },
  }));
  const container = {
    replaceChildren() {
      events.push('clear');
    },
  };
  const first = lifecycle.attach(container, {}, () => {});
  await new Promise((resolve) => setImmediate(resolve));
  first.detach();
  const second = lifecycle.attach(container, {}, () => {});
  finishMount();
  await second.ready;
  assert.deepEqual(events, ['mount1', 'dispose1', 'clear', 'mount2']);
  second.detach();
});

test('load and mount failures are visible', async () => {
  const states = [];
  const lifecycle = createNativeLifecycle(async () => {
    throw new Error('missing manifest');
  });
  await lifecycle.attach({ replaceChildren() {} }, {}, (state, error) =>
    states.push([state, error.message]),
  ).ready;
  assert.deepEqual(states, [['error', 'missing manifest']]);
});
