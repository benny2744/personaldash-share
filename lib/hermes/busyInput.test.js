import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { composerKeyAction } from './commandStatus.js';
import { eligibleBusyInput, classifyBusyResult, classifyBusyError } from './busyInput.js';

const context = { files: 0, processing: 0, recording: false, liveVoiceActive: false, disabled: false, offline: false, pasteBlocked: false };
const state = { running: true, connectionState: 'open', liveSessionId: 'live', switching: false };
test('busy input fails closed for all gate conditions', () => {
  assert.equal(eligibleBusyInput({state, context, text:'hello'}).ok, true);
  for (const key of ['files','processing','recording','liveVoiceActive','disabled','offline','pasteBlocked']) {
    assert.equal(eligibleBusyInput({state, context: {...context, [key]: key === 'files' || key === 'processing' ? 1 : true}, text:'hi'}).ok, false, key);
    const copy = {...context}; delete copy[key];
    assert.equal(eligibleBusyInput({state, context: copy, text:'hi'}).ok, false, key);
  }
  for (const [key, value] of Object.entries({running:false, connectionState:'closed', liveSessionId:null, switching:true, pendingPrompt:{}, approval:{}, clarify:{}, sudo:{}, secret:{}}))
    assert.equal(eligibleBusyInput({state:{...state,[key]:value}, context, text:'hi'}).ok, false, key);
  for (const key of ['switching','modelSwitching','locked']) assert.equal(eligibleBusyInput({state,context,text:'hi',[key]:true}).ok,false,key);
  for (const text of ['/help','/unknown','']) assert.equal(eligibleBusyInput({state,context,text}).ok,false,text);
  assert.equal(eligibleBusyInput({state,context,text:'//hello'}).text, '/hello');
});
test('typed acknowledgements and errors distinguish uncertainty', () => {
  for (const [action,status,expected] of [['queue','queued','accepted'],['queue','streaming','accepted'],['steer','queued','accepted'],['steer','rejected','rejected'],['queue','steered','unknown'],['queue','redirected','unknown'],['steer','streaming','unknown']])
    assert.equal(classifyBusyResult(action,{status}).kind,expected);
  for (const code of [4002,4010,-32601,-32602]) assert.equal(classifyBusyError({code}).kind,'rejected');
  for (const code of [4090,-32603,0,undefined]) assert.equal(classifyBusyError({code,data:{reason:'SESSION_OWNER_UNCONFIRMED'}}).kind,'unknown');
});
test('accepted statuses carry distinct truthful notices', () => {
  for (const [action, status, notice] of [['queue','queued','Accepted for a later turn'], ['queue','streaming','Previous turn ended; this turn started'], ['steer','queued','Steer accepted']])
    assert.deepEqual(classifyBusyResult(action, {status}), {kind:'accepted', status, notice});
});

test('composer binds busy controls without touching idle submission or stop', () => {
  const composer = readFileSync('components/hermes/Composer.js', 'utf8');
  const workspace = readFileSync('components/hermes/ChatWorkspace.js', 'utf8');
  for (const binding of ['onQueue={chat.queueMessage}', 'onSteer={chat.steerMessage}', 'busySubmitting={chat.busySubmitting}']) assert.ok(workspace.includes(binding), binding);
  for (const binding of ['files: files.length', 'processing: processingFiles.length', "recording: voiceState === 'recording'", 'liveVoiceActive: Boolean(liveVoice?.active)', 'disabled: Boolean(disabled || sendDisabled)', 'offline: Boolean(offline)', 'eligibleBusyInput({', 'locked: busySubmitting || sending']) assert.ok(composer.includes(binding), binding);
  assert.match(composer, /composerKeyAction\(\{/);
  assert.match(composer, /action === 'queue'\) handleBusy\('queue'\)/);
  assert.match(composer, /action === 'send'\) handleSend\(\)/);
  const handler = composer.slice(composer.indexOf('function handleBusy('), composer.indexOf('function onKeyDown('));
  for (const forbidden of ['handleSend(', 'onSend', 'setFiles(', 'onChange', 'freeze(', 'prepareAttachments']) assert.ok(!handler.includes(forbidden), forbidden);
  assert.match(composer, /onClick=\{\(\) => handleBusy\('queue'\)\}/);
  assert.match(composer, /onClick=\{\(\) => handleBusy\('steer'\)\}/);
  assert.match(composer, /onClick=\{\(\) => onStop\?\.\(\)\}/);
  assert.match(composer, /Queue next/); assert.match(composer, /Steer current/);
});


test('keyboard routing respects composition, palette, newline and busy mode', () => {
  const key = (overrides = {}) => composerKeyAction({key:'Enter', shiftKey:false, isComposing:false, keyCode:13, paletteOpen:false, running:true, ...overrides});
  assert.equal(key(), 'queue');
  assert.equal(key({running:false}), 'send');
  assert.equal(key({shiftKey:true}), 'ignore');
  assert.equal(key({isComposing:true}), 'ignore');
  assert.equal(key({keyCode:229}), 'ignore');
  assert.equal(key({paletteOpen:true}), 'palette-select');
  assert.equal(key({paletteOpen:true, key:'Tab'}), 'palette-select');
  assert.equal(key({paletteOpen:true, key:'ArrowDown'}), 'palette-move');
  assert.equal(key({paletteOpen:true, key:'Escape'}), 'palette-close');
});

test('composer carries rejected paste gate into queue, steer and Enter', () => {
  const source = readFileSync(new URL('../../components/hermes/Composer.js', import.meta.url), 'utf8');
  assert.match(source, /pasteBlocked:\s*Boolean\(pasteBlocked\)/);
  assert.match(source, /if \(!canBusy \|\| sendingRef\.current \|\| !owned\(\)\) return/);
  assert.match(source, /if \(action === 'queue'\) handleBusy\('queue'\)/);
});

test('composer keeps the paste warning separate from delayed file errors', () => {
  const source = readFileSync(new URL('../../components/hermes/Composer.js', import.meta.url), 'utf8');
  assert.match(source, /const \[pasteError, setPasteError\] = useState\(''\)/);
  assert.match(source, /pasteBlocked = Boolean\(pasteError\)/);
  assert.match(source, /\{pasteError\} <button[^\n]+setPasteError\(''\)/);
  const drop = source.slice(source.indexOf('function handleDrop'), source.indexOf('function handlePaste'));
  assert.doesNotMatch(drop, /setPasteError\(''\)/);
});
