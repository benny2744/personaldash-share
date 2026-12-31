import test from 'node:test';
import assert from 'node:assert/strict';
import config from '../../../next.config.mjs';
import { isChatPath } from '../../../sw/chatPath.js';

test('retired chat route redirects temporarily to standard chat', async () => {
  const redirects = await config.redirects();
  assert.deepEqual(redirects.find(({ source }) => source === '/chat-native'), {
    source: '/chat-native', destination: '/chat', permanent: false,
  });
});

test('chat network-only matcher handles queries without matching unrelated paths', () => {
  for (const path of ['/chat?query=1', '/chat-native?from=bookmark', '/chat/thread?x=1']) {
    assert.equal(isChatPath({ url: new URL(path, 'https://example.test') }), true, path);
  }
  for (const path of ['/chatting?x=1', '/other/chat?x=1', '/api/chat?x=1']) {
    assert.equal(isChatPath({ url: new URL(path, 'https://example.test') }), false, path);
  }
});
