import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateRelocation } from './relocate.js';

test('relocation accepts only visible paths below workflow roots', () => {
  assert.equal(validateRelocation({ sourcePath: 'inbox/a.txt', newName: '新 a.txt' }), 'inbox/新 a.txt');
  assert.equal(validateRelocation({ sourcePath: 'inbox/a', destinationDirectory: 'outputs' }), 'outputs/a');
  for (const value of [
    { sourcePath: 'inbox', newName: 'x' },
    { sourcePath: 'inbox/a', newName: '../x' },
    { sourcePath: 'inbox/a', destinationDirectory: 'outputs/.hidden' },
    { sourcePath: 'inbox/a', destinationDirectory: 'inbox/a/sub' },
    { sourcePath: 'inbox/a', newName: 'a' },
    { sourcePath: 'inbox/a', destinationDirectory: '' },
  ]) assert.throws(() => validateRelocation(value));
});
