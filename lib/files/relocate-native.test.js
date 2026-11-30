import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { relocateExchange } from './relocate.js';

test('native relocation preserves contents and refuses overwrite and symlinks', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'exchange-test-'));
  const root = path.join(base, 'root');
  const helper = path.join(base, 'helper');
  try {
    execFileSync('cc', ['-O2', '-Wall', '-Wextra', '-Werror', 'native/exchange-relocate.c', '-o', helper]);
    await fs.mkdir(path.join(root, 'inbox'), { recursive: true });
    await fs.mkdir(path.join(root, 'outputs'));
    await fs.writeFile(path.join(root, 'inbox', 'a'), 'alpha');
    assert.equal(await relocateExchange(root, { sourcePath: 'inbox/a', newName: '新 a' }, helper), 'inbox/新 a');
    await fs.mkdir(path.join(root, 'inbox', 'folder'));
    await fs.writeFile(path.join(root, 'inbox', 'folder', 'child'), 'child');
    await relocateExchange(root, { sourcePath: 'inbox/folder', destinationDirectory: 'outputs' }, helper);
    assert.equal(await fs.readFile(path.join(root, 'outputs', 'folder', 'child'), 'utf8'), 'child');
    await fs.writeFile(path.join(root, 'outputs', '新 a'), 'existing');
    await assert.rejects(relocateExchange(root, { sourcePath: 'inbox/新 a', destinationDirectory: 'outputs' }, helper), { status: 409 });
    assert.equal(await fs.readFile(path.join(root, 'inbox', '新 a'), 'utf8'), 'alpha');
    assert.equal(await fs.readFile(path.join(root, 'outputs', '新 a'), 'utf8'), 'existing');
    await fs.symlink(path.join(root, 'outputs'), path.join(root, 'inbox', 'link'));
    await assert.rejects(relocateExchange(root, { sourcePath: 'inbox/新 a', destinationDirectory: 'inbox/link' }, helper));
    await fs.symlink('新 a', path.join(root, 'inbox', 'linkfile'));
    await assert.rejects(relocateExchange(root, { sourcePath: 'inbox/linkfile', newName: 'other' }, helper));
    await assert.rejects(relocateExchange(root, { sourcePath: 'inbox/新 a', newName: 'x' }, path.join(base, 'missing')), { status: 503 });
    await fs.mkdir(path.join(root, 'inbox', 'one'));
    await fs.mkdir(path.join(root, 'inbox', 'two'));
    await fs.writeFile(path.join(root, 'inbox', 'one', 'race'), 'one');
    await fs.writeFile(path.join(root, 'inbox', 'two', 'race'), 'two');
    const racers = await Promise.allSettled(['one', 'two'].map((dir) => relocateExchange(root, { sourcePath: `inbox/${dir}/race`, destinationDirectory: 'outputs' }, helper)));
    assert.equal(racers.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(racers.filter((r) => r.status === 'rejected' && r.reason.status === 409).length, 1);
    const winner = await fs.readFile(path.join(root, 'outputs', 'race'), 'utf8');
    const loser = winner === 'one' ? 'two' : 'one';
    assert.equal(await fs.readFile(path.join(root, 'inbox', loser, 'race'), 'utf8'), loser);
  } finally { await fs.rm(base, { recursive: true, force: true }); }
});
