import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nextFollow, readPosition } from './stickToBottom.js';

const at = (scrollTop, scrollHeight = 2000, clientHeight = 500) =>
  readPosition({ scrollTop, scrollHeight, clientHeight });

test('content growing below a pinned reader keeps following', () => {
  assert.equal(nextFollow(true, at(1500, 3000), at(1500)), true);
});

test('rows measuring taller than estimated above the reader keeps following', () => {
  assert.equal(nextFollow(true, at(1900, 2600), at(1500)), true);
});

test('a shrinking view or content does not count as scrolling away', () => {
  // The browser clamps `top` when content collapses; the reader is still at the end.
  assert.equal(nextFollow(true, at(1200, 1700), at(1500)), true);
  // The keyboard closing enlarges the view and lowers `top` by the same amount.
  assert.equal(nextFollow(true, at(1200, 2000, 800), at(1500)), true);
});

test('any upward scroll by the reader stops following', () => {
  assert.equal(nextFollow(true, at(1470), at(1500)), false);
  assert.equal(nextFollow(true, at(900), at(1500)), false);
});

test('following resumes only once the reader returns near the bottom', () => {
  assert.equal(nextFollow(false, at(1000), at(900)), false);
  assert.equal(nextFollow(false, at(1430), at(1000)), true);
  assert.equal(nextFollow(false, at(1500), at(1430)), true);
});

test('a rubber-band overscroll is not a scroll', () => {
  assert.deepEqual(at(1540), { top: 1500, distance: 0 });
  assert.equal(nextFollow(true, at(1500), at(1540)), true);
});
