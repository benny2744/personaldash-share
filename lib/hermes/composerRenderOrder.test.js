'use strict';

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as espreeParse } from 'espree';

/**
 * Guards against the 2026-11-10 /chat outage: the Composer body referenced
 * `voiceState` (destructured from useVoiceDictation) several lines BEFORE the
 * destructuring ran, so every first render — including production SSR — threw
 * "Cannot access 'M' before initialization" and the whole chat page 500'd.
 * ESLint does not flag use-before-define here and JSX files cannot be
 * imported by the plain-node test runner, so this parses the source instead:
 * every reference to a voice-destructured identifier must come AFTER the
 * declaration that binds it.
 */

const COMPOSER_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../components/hermes/Composer.js',
);

function walk(node, parent, visit) {
  if (!node || typeof node.type !== 'string') return;
  visit(node, parent);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const item of value) walk(item, node, visit);
    } else if (value && typeof value.type === 'string') {
      walk(value, node, visit);
    }
  }
}

describe('composer render order', () => {
  it('never references voice-destructured state before it is declared', () => {
    const source = fs.readFileSync(COMPOSER_PATH, 'utf8');
    const ast = espreeParse(source, {
      ecmaVersion: 'latest',
      sourceType: 'module',
      ecmaFeatures: { jsx: true },
    });

    // The `const { voiceState, ... } = voice;` binding inside the component.
    const declarations = new Map(); // name -> declaration start offset
    const identifiers = [];
    walk(ast, null, (node, parent) => {
      if (
        node.type === 'VariableDeclarator' &&
        node.id?.type === 'ObjectPattern' &&
        node.init?.type === 'Identifier' &&
        node.init.name === 'voice'
      ) {
        for (const property of node.id.properties) {
          if (property.value?.type === 'Identifier') {
            declarations.set(property.value.name, node.start);
          }
        }
      }
      if (node.type === 'Identifier') {
        identifiers.push([node, parent]);
      }
    });

    assert.ok(
      declarations.has('voiceState'),
      'Composer must destructure voiceState from the voice hook (this test walks that binding)',
    );

    const earlyRefs = [];
    for (const [node, parent] of identifiers) {
      if (!declarations.has(node.name)) continue;
      // Property keys (`voiceState: alias`) are not references.
      const isKey = parent?.type === 'Property' && parent.key === node;
      if (!isKey && node.start < declarations.get(node.name)) {
        earlyRefs.push(`${node.name} @ offset ${node.start}`);
      }
    }

    assert.deepEqual(
      earlyRefs,
      [],
      `voice state referenced before declaration: ${earlyRefs.join(', ')}`,
    );
  });
});

// Source binding guard; browser geometry remains the acceptance test.
describe('composer short-height layout', () => {
  it('bounds the footer to its flex parent and keeps controls outside the scrollable auxiliary region', () => {
    const source = fs.readFileSync(COMPOSER_PATH, 'utf8');
    assert.match(source, /data-composer-auxiliary[^>]*className="chat-composer-auxiliary min-h-0 overflow-auto"/);
    const aux = source.indexOf('data-composer-auxiliary');
    const grip = source.indexOf('<ComposerGrip', aux);
    const textarea = source.indexOf('<Textarea', grip);
    assert.ok(source.indexOf('role="listbox"', aux) < grip);
    assert.ok(grip < textarea);
    assert.ok(textarea < source.indexOf('data-layout="chat-composer-controls"', textarea));
  });
});
