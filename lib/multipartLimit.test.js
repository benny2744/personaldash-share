import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MULTIPART_BUFFER_MAX_BYTES, multipartLimitRejection } from './multipartLimit.js';

function request(headers) {
  let calls = 0;
  return {
    headers: new Headers(headers),
    formData: async () => { calls += 1; return new FormData(); },
    calls: () => calls,
  };
}

const ROUTES = [
  'app/api/meetings/process/route.js',
  'app/api/exchange/upload/route.js',
  'app/api/hermes/attachments/extract/route.js',
];

test('multipart pre-check rejects an oversized or unlengthed body before formData', async () => {
  assert.equal(MULTIPART_BUFFER_MAX_BYTES, 40 * 1024 * 1024);
  const big = request({ 'content-length': String(MULTIPART_BUFFER_MAX_BYTES + 1) });
  const blocked = multipartLimitRejection(big);
  assert.equal(blocked.status, 413);
  assert.equal(big.calls(), 0);
  const missing = request({});
  assert.equal(multipartLimitRejection(missing).status, 413);
  assert.equal(multipartLimitRejection(request({ 'transfer-encoding': 'chunked' })), null);
  assert.equal(multipartLimitRejection(request({ 'content-length': '1024' })), null);
});

test('the three upload routes return that 413 before they parse the body', () => {
  for (const route of ROUTES) {
    const source = readFileSync(new URL(`../${route}`, import.meta.url), 'utf8');
    const guard = source.indexOf('multipartLimitRejection');
    const parse = source.indexOf('request.formData()');
    const respond = source.indexOf('blocked.status');
    assert.ok(guard > 0 && respond > guard && parse > respond, route);
  }
});

test('single-post meeting uploads stay under the buffer cap', () => {
  const config = readFileSync(new URL('./config.js', import.meta.url), 'utf8');
  assert.match(config, /MEETING_UPLOAD_CHUNK_THRESHOLD',\s*\n\s*40 \* 1024 \* 1024/);
});
