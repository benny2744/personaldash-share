import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LAB_NATIVE_FILES,
  createNativeFileAdapters,
  nativeFilesConfig,
  prodNativeFiles,
} from './nativeFileLinks.js';

const owner = '/hermes';
const labAdapters = createNativeFileAdapters(LAB_NATIVE_FILES);
const prodAdapters = createNativeFileAdapters(prodNativeFiles());

test('production adapters map live vault/exchange roots to dashboard endpoints', () => {
  const map = prodAdapters.resolveFileLink;
  assert.deepEqual(map('/home/user/brain/notes/Hello world.md', owner), {
    href: '/files?preview=notes%2FHello%20world.md',
    kind: 'vault-preview',
  });
  assert.deepEqual(map('file:///home/user/brain/docs/test.pdf', owner), {
    href: '/files?preview=docs%2Ftest.pdf',
    kind: 'vault-preview',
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
    href: '/files?preview=docs%2Ftest.pdf',
    kind: 'vault-preview',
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
