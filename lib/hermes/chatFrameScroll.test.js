import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => readFileSync(path.join(root, rel), 'utf8');

const FIXED_ROUTES = ['chat', 'hermes-frame', 'opencode-frame', 'terminal'];

test('fixed-frame routes lock the document instead of scrolling the main frame', () => {
  const css = read('app/globals.css');
  for (const route of FIXED_ROUTES) {
    assert.match(css, new RegExp(`html:has\\(\\.app-shell\\[data-route='${route}'\\]\\)`));
    assert.match(css, new RegExp(`\\.app-shell\\[data-route='${route}'\\]`));
  }
  assert.match(css, /\.app-shell\[data-route='chat'\][\s\S]*?\{[^}]*height:\s*100dvh/);
  assert.match(css, /\.app-shell\[data-route='chat'\][\s\S]*?\{[^}]*min-height:\s*0/);
  assert.match(css, /\.app-shell\[data-route='chat'\][\s\S]*?\{[^}]*overflow:\s*hidden/);
  assert.match(css, /html:has\(\.app-shell\[data-route='chat'\]\)[\s\S]*?\{[^}]*overflow:\s*hidden/);
  assert.match(css, /html:has\(\.app-shell\[data-route='chat'\]\)[\s\S]*?\{[^}]*overscroll-behavior:\s*none/);
  assert.match(read('app/layout.js'), /interactiveWidget:\s*'resizes-content'/);
});

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (name.endsWith('.js')) out.push(full);
  }
  return out;
}

test('chat components do not scroll the document via scrollIntoView', () => {
  const files = walk(path.join(root, 'components/hermes'));
  const hits = files.filter((file) => readFileSync(file, 'utf8').includes('scrollIntoView'));
  assert.deepEqual(hits, []);
});
