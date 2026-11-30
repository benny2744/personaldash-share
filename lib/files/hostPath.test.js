import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as hostPaths from '../hostPaths.js';
const { fileHostRoots, joinHostPath } = hostPaths;

test('host roots and copied paths preserve names without guessing lab mappings', () => {
  assert.deepEqual(fileHostRoots({ home: '/home/user', exchange: 'exchange', vault: 'brain' }), { exchange: '/home/user/exchange', vault: '/home/user/brain' });
  assert.equal(joinHostPath('/home/user/exchange', 'inbox/你好 report.txt'), '/home/user/exchange/inbox/你好 report.txt');
  assert.equal(joinHostPath('/home/user/exchange', '../secret'), null);
  assert.deepEqual(fileHostRoots({ lab: true, labRoot: '/lab', exchangePath: '/lab/exchange', vaultPath: '/lab/vault' }), { exchange: null, vault: null });
  assert.deepEqual(fileHostRoots({ lab: true, labRoot: '/other', exchangePath: '/exchange', vaultPath: '/vault' }), { exchange: null, vault: null });
});
