import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const active = (text) => text.replace(/^\s*#.*$/gm, '').replace(/\\\s*\n\s*/g, ' ');

test('production dependency install does not persist or require SSH credentials', () => {
  const dockerfile = active(read('Dockerfile'));
  const deps = dockerfile.match(/FROM base AS deps\b([\s\S]*?)(?=^FROM\s)/im)?.[1];
  assert.ok(deps, 'production deps stage exists');
  assert.match(deps, /apk add --no-cache libc6-compat\b/);
  assert.match(deps, /pnpm install --frozen-lockfile\b/);
  assert.doesNotMatch(dockerfile, /--mount\s*=\s*type=(?:secret|ssh)\b|\/run\/secrets\/|(?:^|[\s/])\.ssh(?:[\/\s]|$)|github_ssh_key|ssh-keyscan/mi);
  assert.doesNotMatch(deps, /\b(?:git|openssh-client)\b/);
});

test('builder copies the Corepack cache before the source and Prisma generation', () => {
  const dockerfile = active(read('Dockerfile'));
  const builder = dockerfile.match(/FROM base AS builder\b([\s\S]*?)(?=^FROM\s)/im)?.[1];
  assert.ok(builder, 'production builder stage exists');
  assert.match(builder, /^COPY\s+--from=deps\s+\/root\/\.cache\/node\/corepack\s+\/root\/\.cache\/node\/corepack\s*\n[\s\S]*?^COPY\s+\.\s+\.\s*\n[\s\S]*?^RUN\s+pnpm exec prisma generate\b/m);
});

test('runner normalizes readability of copied runtime assets', () => {
  const dockerfile = active(read('Dockerfile'));
  const runner = dockerfile.match(/FROM base AS runner\b([\s\S]*)/i)?.[1];
  assert.ok(runner, 'production runner stage exists');
  const chmod = runner.match(/^RUN\s+chmod\s+-R\s+a\+rX\s+([^\n]+)/m)?.[1]?.split(/\s+/);
  assert.ok(chmod, 'recursive read/traverse normalization exists');
  for (const path of ['/app/prisma', '/app/prisma.config.ts', '/app/analysis', '/app/public']) {
    assert.ok(chmod.includes(path), `${path} is normalized`);
  }
});

test('Compose does not supply the retired build key', () => {
  const compose = active(read('docker-compose.yml'));
  assert.doesNotMatch(compose, /github_ssh_key/);
});
