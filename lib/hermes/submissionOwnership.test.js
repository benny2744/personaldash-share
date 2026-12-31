import { test } from 'node:test';
import assert from 'node:assert/strict';
import { restoreSubmissionFiles, supersededSubmissionError } from './submissionOwnership.js';

test('stale results cannot restore files', () => {
  const pending = [{ name: 'synthetic.png' }];
  const current = [{ name: 'new.png' }];
  assert.deepEqual(restoreSubmissionFiles(supersededSubmissionError(), pending, current), { files: current, message: '' });
  assert.deepEqual(restoreSubmissionFiles(new Error('unknown outcome'), pending, current).files, [...pending, ...current]);
});


test('a failed acknowledgement cannot hide a later invalid-paste error', async () => {
  const { submissionFileError } = await import('./submissionOwnership.js');
  for (const outcome of ['', 'Submission failed.']) {
    assert.equal(submissionFileError('Invalid pasted image.', outcome), 'Invalid pasted image.');
  }
  assert.equal(submissionFileError('', 'Submission failed.'), 'Submission failed.');
});
