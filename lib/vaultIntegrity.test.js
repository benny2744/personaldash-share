import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

test('vault saves preserve live metadata, reject stale drafts, and flag incomplete scans', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vault-editor-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  process.env.VAULT_PATH = root;
  t.mock.method(globalThis, 'fetch', async () => new Response(''));
  const { saveEditorNote } = await import('./syncWorker.js');
  const { fileExists, listMarkdownFiles } = await import('./vault.js');
  const note = path.join(root, 'note.md');
  const frontmatter = '---\nStatus: Done # edited via sidebar\n---\n';
  await fs.writeFile(note, frontmatter + 'before');
  const results = await Promise.all(['one', 'two'].map(markdown =>
    saveEditorNote('note.md', { baseBody: 'before', markdown })));
  assert.equal(results[1].conflict, true);
  assert.equal(await fs.readFile(note, 'utf8'), frontmatter + 'one');
  assert.equal((await saveEditorNote('note.md', { content: 'replace' })).preconditionRequired, true);
  assert.equal((await saveEditorNote('note.md', { content: 'replace', baseHash: 'stale' })).conflict, true);
  assert.equal((await saveEditorNote('note.md', { content: 'replace', baseHash: results[0].contentHash })).content, 'replace');
  assert.equal(await fileExists('missing.md'), false);
  const denied = Object.assign(new Error('fixture'), { code: 'EACCES' });
  t.mock.method(fs, 'access', async () => { throw denied; });
  await assert.rejects(fileExists('note.md'), { code: 'EACCES' });
  const readdir = fs.readdir.bind(fs);
  await fs.mkdir(path.join(root, 'unreadable'));
  t.mock.method(fs, 'readdir', async (dir, options) => {
    if (path.basename(dir) === 'unreadable') throw denied;
    return readdir(dir, options);
  });
  const skipped = [];
  assert.deepEqual(await listMarkdownFiles('', dir => skipped.push(dir)), ['note.md']);
  assert.deepEqual(skipped, [path.join(root, 'unreadable')]);
});
