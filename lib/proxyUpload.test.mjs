import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import nextConfig from '../next.config.mjs';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const lines = (text) => text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith('#'));

test('production context excludes the lab proxy and retains common exclusions', () => {
  const production = lines(read('Dockerfile.dockerignore'));
  for (const rule of lines(read('.dockerignore'))) assert.ok(production.includes(rule), `missing common rule: ${rule}`);
  for (const rule of ['proxy.js', 'scripts/lab-*.mjs', 'prisma.lab.config.ts', 'docker-entrypoint.lab.sh', 'retrieval-lab-datasets', '**/*.test.js', '**/*.test.mjs', 'lib/caldav/fixtures', 'scripts/voice-bench/fixtures']) {
    assert.ok(production.includes(rule), `missing production exclusion: ${rule}`);
  }
  assert.ok(!production.includes('lib/labMode.js'));
  assert.ok(!production.includes('lib/labSafety.js'));
  assert.equal(nextConfig.experimental?.proxyClientMaxBodySize, undefined);
  for (const route of ['app/api/meetings/process/route.js', 'app/api/exchange/upload/route.js', 'app/api/hermes/attachments/extract/route.js']) {
    const source = read(route);
    const guard = source.indexOf('multipartLimitRejection');
    const parse = source.indexOf('request.formData()');
    assert.ok(guard > 0 && parse > guard, `${route} must reject before formData()`);
  }
});

test('lab context explicitly retains the proxy and lab runtime inputs', () => {
  const lab = lines(read('Dockerfile.lab.dockerignore'));
  for (const rule of ['!proxy.js', '!lib/**', '!scripts/lab-db.mjs', '!scripts/lab-seed.mjs', '!prisma.lab.config.ts', '!docker-entrypoint.lab.sh']) {
    assert.ok(lab.includes(rule), `missing lab inclusion: ${rule}`);
  }
  assert.ok(!lines(read('.dockerignore')).includes('proxy.js'));
  assert.match(read('Dockerfile.lab'), /COPY \. \./);
  assert.match(read('Dockerfile'), /COPY \. \./);
});
