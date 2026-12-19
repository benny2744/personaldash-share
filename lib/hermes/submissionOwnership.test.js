import { test } from 'node:test';
import assert from 'node:assert/strict';
import { consumeOriginDraft, restoreSubmissionFiles, submissionIsCurrent, supersededSubmissionError } from './submissionOwnership.js';

test('stale results cannot restore files or consume another draft', () => {
  const pending = [{ name: 'synthetic.png' }];
  const current = [{ name: 'new.png' }];
  assert.deepEqual(restoreSubmissionFiles(supersededSubmissionError(), pending, current), { files: current, message: '' });
  assert.deepEqual(restoreSubmissionFiles(new Error('unknown outcome'), pending, current).files, [...pending, ...current]);
  let saved = false;
  const args = { key: 'one', snapshot: 'first', revision: 1, currentRevision: 2, current: true, load: () => 'first', save: () => { saved = true; } };
  assert.equal(consumeOriginDraft(args), false);
  assert.equal(consumeOriginDraft({ ...args, currentRevision: 1, current: false }), false);
  assert.equal(saved, false);
  assert.equal(consumeOriginDraft({ ...args, currentRevision: 1 }), true);
  assert.equal(saved, true);
});


test('deleting the active session fences an ambiguous delayed failure from the new draft', async () => {
  const profileRef = { current: 1 }, sessionRef = { current: 2 }, attachmentRef = { current: 3 };
  const ownership = { profileGeneration: 1, sessionGeneration: 2, attachmentOwner: 3, profileRef, sessionRef, attachmentRef };
  let reject;
  const response = new Promise((_, fail) => { reject = fail; });
  let draft = 'old draft';
  const pending = response.catch(error => {
    if (!submissionIsCurrent(ownership)) throw supersededSubmissionError();
    draft = 'old draft';
    throw error;
  });
  attachmentRef.current++;
  sessionRef.current++;
  draft = 'new draft';
  reject(Error('unknown acknowledgement'));
  await assert.rejects(pending, { code: 'HERMES_SUBMISSION_SUPERSEDED' });
  assert.equal(draft, 'new draft');
  assert.equal(submissionIsCurrent(ownership), false);
});

test('a failed acknowledgement cannot hide a later invalid-paste error', async () => {
  const { submissionFileError } = await import('./submissionOwnership.js');
  for (const outcome of ['', 'Submission failed.']) {
    assert.equal(submissionFileError('Invalid pasted image.', outcome), 'Invalid pasted image.');
  }
  assert.equal(submissionFileError('', 'Submission failed.'), 'Submission failed.');
});

test('storage helper refuses stale or unavailable values', () => {
  for (const load of [() => 'stale', () => { throw Error('unavailable'); }]) {
    let cleared = false;
    assert.equal(consumeOriginDraft({ key: 'one', snapshot: 'sent', revision: 3, currentRevision: 3, current: true, load, save: () => { cleared = true; } }), false);
    assert.equal(cleared, false);
  }
});

test('navigation consumes only the originating in-memory draft and retains later edits', async () => {
  const { createDraftMemory } = await import('./submissionOwnership.js');
  const store = createDraftMemory({ load: () => 'stale', save: () => { throw Error('storage denied'); } });
  store.write('profile-a', 'session-a', 'submitted');
  const sent = store.capture('profile-a', 'session-a');
  store.write('profile-b', 'session-b', 'new view');
  assert.equal(store.consume(sent, false), true);
  assert.equal(store.read('profile-a', 'session-a'), '');
  assert.equal(store.read('profile-b', 'session-b'), 'new view');
  store.write('profile-a', 'session-a', 'later edit');
  assert.equal(store.consume(sent, false), false);
  assert.equal(store.read('profile-a', 'session-a'), 'later edit');
});
