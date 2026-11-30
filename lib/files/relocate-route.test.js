import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

test('route denies cross-origin and performs an isolated same-origin rename', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'exchange-route-'));
  try {
    process.env.EXCHANGE_PATH = path.join(base, 'root');
    process.env.EXCHANGE_RELOCATE_HELPER = path.join(base, 'helper');
    await fs.mkdir(path.join(process.env.EXCHANGE_PATH, 'inbox'), { recursive: true });
    await fs.writeFile(path.join(process.env.EXCHANGE_PATH, 'inbox', 'a'), 'data');
    execFileSync('cc', ['-O2', 'native/exchange-relocate.c', '-o', process.env.EXCHANGE_RELOCATE_HELPER]);
    const { PATCH } = await import('../../app/api/exchange/relocate/route.js');
    const request = (origin, fetchSite = 'same-origin') => new Request('http://localhost/api/exchange/relocate', { method: 'PATCH', headers: { origin, ...(fetchSite ? { 'sec-fetch-site': fetchSite } : {}), 'content-type': 'application/json' }, body: JSON.stringify({ sourcePath: 'inbox/a', newName: 'b' }) });
    assert.equal((await PATCH(request('http://evil.example'))).status, 403);
    assert.equal((await PATCH(request('https://localhost', null))).status, 403);
    assert.equal((await PATCH(request('http://localhost', 'cross-site'))).status, 403);
    assert.equal((await PATCH(request('https://localhost', 'same-site'))).status, 403);
    // Cloudflare terminates TLS; local Caddy forwards to Next over HTTP.
    const result = await PATCH(request('https://localhost'));
    assert.equal(result.status, 200);
    assert.equal((await result.json()).path, 'inbox/b');
    assert.equal(await fs.readFile(path.join(process.env.EXCHANGE_PATH, 'inbox', 'b'), 'utf8'), 'data');
  } finally { await fs.rm(base, { recursive: true, force: true }); }
});
