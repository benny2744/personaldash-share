import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { composerKeyAction } from './commandStatus.js';
import { consumeOriginDraft } from './submissionOwnership.js';
import { eligibleBusyInput, classifyBusyResult, classifyBusyError, runBusyInput, busyPendingForView, releaseBusyPending } from './busyInput.js';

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
test('single RPC, captured profile, guarded consumption and lock owner', async () => {
  let calls=[]; let release; const pending = new Promise(resolve => { release=resolve; });
  const lock={current:false}, scope={current:null}; let consumed=0, notice=''; let owned=true;
  const runtime={prompt:{submit:(...args)=>{calls.push(args);return pending;}},sessions:{steer:()=>{throw Error('fallback');}}};
  const args={action:'queue',state,context,text:'hello',runtime,profile:'p',profileGen:1,sessionGen:2,draftRevision:3,originDraft:'hello',storedId:'stored',lock,scope,owned:()=>owned,consume:()=>{consumed++;},notice:x=>{notice=x;},setSubmitting:()=>{}};
  const first=runBusyInput(args);
  assert.equal((await runBusyInput(args)).kind,'blocked');
  assert.deepEqual(calls,[['live','hello',{queued:true,profile:'p'}]]);
  assert.equal(scope.current.liveId,'live');
  release({status:'streaming'}); assert.equal((await first).kind,'accepted'); assert.equal(consumed,1); assert.ok(notice); assert.equal(lock.current,false);
  let resolve2; const p2=new Promise(r=>{resolve2=r;}); runtime.sessions.steer=(...a)=>{calls.push(a);return p2;};
  const second=runBusyInput({...args,action:'steer'}); owned=false; lock.current='new-owner'; resolve2({status:'queued'}); await second;
  assert.equal(consumed,1); assert.equal(lock.current,'new-owner'); assert.deepEqual(calls[1],['live','hello']);
});
test('unexpected outcomes consume the draft while refusals preserve it without fallback', async () => {
 for (const result of [{status:'rejected'},{status:'redirected'}]) {
  let calls=0,consumed=0; const lock={current:false};
  const runtime={sessions:{steer:async()=>{calls++; return result;}},prompt:{submit:()=>{throw Error('unexpected queue');}}};
  const o=await runBusyInput({action:'steer',state,context,text:'hello',runtime,profile:'p',lock,scope:{current:null},owned:()=>true,consume:()=>consumed++,notice:()=>{},setSubmitting:()=>{}});
  assert.equal(calls,1); assert.equal(consumed,result.status === 'rejected' ? 0 : 1); assert.notEqual(o.kind,'accepted');
 }
});


test('preflight ownership and invalid actions do not issue RPCs', async () => {
  let calls = 0;
  const runtime = { sessions: { steer: () => { calls++; } } };
  const args = { action: 'steer', state, context, text: 'hi', runtime, lock: { current: false }, scope: { current: null }, owned: () => false };
  assert.equal((await runBusyInput(args)).kind, 'blocked');
  assert.equal((await runBusyInput({ ...args, action: 'other', owned: () => true })).kind, 'blocked');
  assert.equal(calls, 0);
});

test('RPC uncertainty and local callback failure do not cause replay', async () => {
  let calls = 0;
  const args = { action: 'steer', state, context, text: 'hi', lock: { current: false }, scope: { current: null }, owned: () => true,
    runtime: { sessions: { steer: async () => { calls++; throw Error('transport'); } } }, notice: () => {}, setSubmitting: () => {} };
  const unknown = await runBusyInput(args);
  assert.equal(unknown.kind, 'unknown');
  assert.match(unknown.notice, /Check the chat before sending again/);
  args.runtime.sessions.steer = async () => { calls++; return { status: 'queued' }; };
  args.consume = () => { throw Error('local storage'); };
  const accepted = await runBusyInput(args);
  assert.equal(accepted.kind, 'accepted');
  assert.ok(accepted.localError);
  assert.equal(calls, 2);
  assert.equal(args.lock.current, false);
});

test('accepted statuses carry distinct truthful notices', () => {
  for (const [action, status, notice] of [['queue','queued','Accepted for a later turn'], ['queue','streaming','Previous turn ended; this turn started'], ['steer','queued','Steer accepted']])
    assert.deepEqual(classifyBusyResult(action, {status}), {kind:'accepted', status, notice});
});

test('pending stamps are view-owned and an older completion cannot release a newer stamp', () => {
  const runtime = {}; const stamp = {runtime, profile:'p', profileGen:1, sessionGen:2, liveId:'live'};
  assert.equal(busyPendingForView(stamp, {...stamp, switching:false}), true);
  for (const [key,value] of Object.entries({runtime:{},profile:'other',profileGen:2,sessionGen:3,liveId:'other',switching:true}))
    assert.equal(busyPendingForView(stamp, {...stamp,switching:false,[key]:value}), false, key);
  const newer = {...stamp};
  assert.equal(releaseBusyPending(newer, stamp), newer);
  assert.equal(releaseBusyPending(stamp, stamp), null);
});
test('accepted RPC with failed local consumption reports uncertainty without replay', async () => {
  let calls=0, message='';
  const outcome = await runBusyInput({action:'queue',state,context,text:'hi',profile:'p', lock:{current:false},scope:{current:null},owned:()=>true,
    runtime:{prompt:{submit:async()=>{calls++;return {status:'queued'};}}}, consume:()=>{throw Error('storage');}, notice:value=>{message=value;}});
  assert.equal(outcome.kind,'accepted'); assert.equal(calls,1); assert.match(message,/Check the chat/); assert.ok(outcome.localError);
});

test('draft consumption requires the raw snapshot, revision and ownership', () => {
  let value='//literal', writes=0;
  const args={key:'stored', snapshot:'//literal', revision:4, currentRevision:4, current:true, load:()=>value, save:()=>{writes++; value='';}};
  assert.equal(consumeOriginDraft({...args,currentRevision:5}), false);
  assert.equal(consumeOriginDraft({...args,current:false}), false);
  assert.equal(writes,0); assert.equal(consumeOriginDraft(args),true); assert.equal(writes,1);
});
test('hook binds busy actions to shared lock, strict draft guards and staged scope', () => {
  const source=readFileSync(new URL('../../hooks/useHermesChat.js', import.meta.url), 'utf8');
  for (const token of ['runBusyInput({ action', 'lock: sendLockRef, scope: busyCanonicalScopeRef', 'consume, consumeDetached: consume', "submitBusyMessage('queue', text, context)", "submitBusyMessage('steer', text, context)", 'busyPendingForView(busyPending', 'releaseBusyPending(pending, stamp)', '    queueMessage,', '    steerMessage,', '    busySubmitting,']) assert.ok(source.includes(token), token);
});


test('composer binds busy controls without touching idle submission or stop', () => {
  const composer = readFileSync('components/hermes/Composer.js', 'utf8');
  const workspace = readFileSync('components/hermes/ChatWorkspace.js', 'utf8');
  for (const binding of ['onQueue={chat.queueMessage}', 'onSteer={chat.steerMessage}', 'busySubmitting={chat.busySubmitting}']) assert.ok(workspace.includes(binding), binding);
  for (const binding of ['files: files.length', 'processing: processingFiles.length', "recording: voiceState === 'recording'", 'liveVoiceActive: Boolean(liveVoice?.active)', 'disabled: Boolean(disabled)', 'offline: Boolean(offline)', 'eligibleBusyInput({', 'locked: busySubmitting || sending']) assert.ok(composer.includes(binding), binding);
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

 test('queue explicit rejection is typed and preserves draft', async () => {
  let consumed=0; const scope={current:null};
  const result=await runBusyInput({action:'queue',state,context,text:'hi',lock:{current:false},scope,owned:()=>true,runtime:{prompt:{submit:async()=>({status:'rejected'})}},consume:()=>consumed++});
  assert.equal(result.kind,'rejected'); assert.equal(consumed,0);
 });
 test('accepted queue tracking survives later steer in the same owner', async () => {
  const scope={current:null}; const runtime={prompt:{submit:async()=>({status:'queued'})},sessions:{steer:async()=>({status:'queued'})}};
  const args={state,context,text:'hi',lock:{current:false},scope,owned:()=>true,runtime,profile:'p',profileGen:1,sessionGen:2,storedId:'stored'};
  await runBusyInput({...args,action:'queue'}); assert.equal(scope.current.trackLaterTurns,true);
  await runBusyInput({...args,action:'steer'}); assert.equal(scope.current.trackLaterTurns,true);
 });

 test('sticky tracking follows a newly known binding but not a changed stored binding', async () => {
  const scope={current:null}; const runtime={prompt:{submit:async()=>({status:'queued'})},sessions:{steer:async()=>({status:'rejected'})}};
  const args={state,context,text:'hi',lock:{current:false},scope,owned:()=>true,runtime,profile:'p',profileGen:1,sessionGen:2};
  await runBusyInput({...args,storedId:null,action:'queue'});
  await runBusyInput({...args,storedId:'stored',action:'steer'}); assert.equal(scope.current.trackLaterTurns,true);
  await runBusyInput({...args,storedId:'different',action:'steer'}); assert.equal(scope.current.trackLaterTurns,false);
 });

test('composer carries rejected paste gate into queue, steer and Enter', () => {
  const source = readFileSync(new URL('../../components/hermes/Composer.js', import.meta.url), 'utf8');
  assert.match(source, /pasteBlocked:\s*Boolean\(pasteBlocked\)/);
  assert.match(source, /if \(!canBusy \|\| sendingRef\.current \|\| !owned\(\)\) return/);
  assert.match(source, /if \(action === 'queue'\) handleBusy\('queue'\)/);
});

test('an uncertain detached queue consumes its original draft without touching the new view', async () => {
  const { createDraftMemory } = await import('./submissionOwnership.js');
  const memory = createDraftMemory({ load: () => '', save: () => {} });
  memory.write('a', 'one', 'submitted');
  const origin = memory.capture('a', 'one');
  let reject;
  let owned = true;
  const pending = runBusyInput({ action: 'queue', state, context, text: 'submitted', lock: { current: false }, scope: { current: null }, owned: () => owned,
    runtime: { prompt: { submit: () => new Promise((_, fail) => { reject = fail; }) } },
    consumeDetached: () => memory.consume(origin, false) });
  owned = false;
  memory.write('a', 'two', 'new view');
  reject(Error('lost acknowledgement'));
  assert.equal((await pending).kind, 'unknown');
  assert.equal(memory.read('a', 'one'), '');
  assert.equal(memory.read('a', 'two'), 'new view');
});

test('composer keeps the paste warning separate from delayed file errors', () => {
  const source = readFileSync(new URL('../../components/hermes/Composer.js', import.meta.url), 'utf8');
  assert.match(source, /const \[pasteError, setPasteError\] = useState\(''\)/);
  assert.match(source, /pasteBlocked = Boolean\(pasteError\)/);
  assert.match(source, /\{pasteError\} <button[^\n]+setPasteError\(''\)/);
  const drop = source.slice(source.indexOf('function handleDrop'), source.indexOf('function handlePaste'));
  assert.doesNotMatch(drop, /setPasteError\(''\)/);
});
