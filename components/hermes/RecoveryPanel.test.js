import { test } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import RecoveryPanel from './RecoveryPanel.js';

test('recovery evidence is labeled, separate and has no replay control', () => {
  const markup = renderToStaticMarkup(React.createElement(RecoveryPanel, { uncertain: true, messages: [
    { id: 1, role: 'user', content: 'saved' },
    { id: 'pending', role: 'user', content: 'ambiguous', recovery: true },
  ] }));
  assert.match(markup, /aria-label="Conversation recovery"/);
  assert.match(markup, /role="status"/);
  assert.match(markup, /ambiguous/);
  assert.doesNotMatch(markup, /saved<|<button|<form|<textarea/);
  assert.equal(renderToStaticMarkup(React.createElement(RecoveryPanel, { messages: [], uncertain: false })), '');
});
