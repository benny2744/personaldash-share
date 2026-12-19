import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import React from 'react';

const source = readFileSync(new URL('./useVoiceDictation.js', import.meta.url), 'utf8')
  .replace("from 'react'", `from '${import.meta.resolve('react')}'`)
  .replace("from '@/lib/hermes/voiceRecording'", `from '${new URL('../lib/hermes/voiceRecording.js', import.meta.url)}'`)
  .replace("from '@/lib/hermes/transcriptDraft'", `from '${new URL('../lib/hermes/transcriptDraft.js', import.meta.url)}'`)
  .replace("import { startStreamingTranscription } from '@/lib/hermes/voiceCapture';", 'const startStreamingTranscription = (...args) => globalThis.__voiceTestStart(...args);');
const { default: useVoiceDictation } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
function harness() {
  const internals = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const slots = []; let index = 0, effects = [], value;
  const d = {
    useRef(initial) { const i = index++; return slots[i] ||= { current: initial }; },
    useState(initial) { const i = index++; if (!(i in slots)) slots[i] = initial; return [slots[i], v => { slots[i] = typeof v === 'function' ? v(slots[i]) : v; }]; },
    useEffect(fn, deps) { const i = index++; if (!slots[i] || deps.some((v,n) => slots[i].deps[n] !== v)) effects.push(() => { slots[i]?.cleanup?.(); slots[i] = { deps, cleanup: fn() }; }); },
  };
  function render() { index=0; effects=[]; const prior=internals.H; internals.H=d; try { const invoke = useVoiceDictation; value=invoke(); } finally { internals.H=prior; } effects.forEach(f=>f()); return value; }
  return { render, unmount() { slots.forEach(s=>s?.cleanup?.()); }, get value() { return value; } };
}
test('late microphone startup after unmount cancels only the old capture', async () => {
  const pending=[]; globalThis.__voiceTestStart = options => new Promise(resolve => pending.push({resolve, options}));
  const old=harness(), next=harness(); old.render(); const a=old.value.start('old'); old.unmount();
  next.render(); const b=next.value.start('new');
  let oldCancelled=0, newCancelled=0;
  pending[1].resolve({ cancel() { newCancelled++; } }); await b;
  pending[0].resolve({ cancel() { oldCancelled++; } }); await a;
  assert.equal(oldCancelled, 1); assert.equal(newCancelled, 0);
  next.unmount(); delete globalThis.__voiceTestStart;
});

test('cancel during startup fences old callbacks and leaves a newer take alone', async () => {
  const pending = [];
  globalThis.__voiceTestStart = options => new Promise(resolve => pending.push({ resolve, options }));
  const h = harness(); h.render();
  const oldStart = h.value.start('old');
  h.value.cancel();
  const newStart = h.value.start('new');
  let oldCancelled = 0, newCancelled = 0;
  pending[1].resolve({ cancel() { newCancelled++; } }); await newStart;
  pending[0].options.onPartial('stale');
  pending[0].options.onSettled({ reason: 'error' });
  pending[0].resolve({ cancel() { oldCancelled++; } }); await oldStart;
  assert.equal(oldCancelled, 1);
  assert.equal(newCancelled, 0);
  assert.equal(h.value.getLastApplied(), 'new');
  h.unmount();
  assert.equal(newCancelled, 1);
  delete globalThis.__voiceTestStart;
});
