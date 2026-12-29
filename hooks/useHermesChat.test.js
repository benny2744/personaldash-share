import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { extractPastedImages } from '../lib/hermes/attachments.js';
import { restoreSubmissionFiles } from '../lib/hermes/submissionOwnership.js';
import { canonicalRefreshEligible } from '../lib/hermes/idleCanonicalRefresh.js';

const runtimes = new Map();
let readCachedTranscript = async () => null;
let writtenTranscripts = [];
let syncDecision = 'replace';
const deferred = () => { let resolve, reject; const promise = new Promise((a,b) => { resolve=a; reject=b; }); return { promise, resolve, reject }; };
const flush = async () => { for (let i=0; i<80; i++) await Promise.resolve(); };
const stub = (path, exports) => mock.module(new URL(path, import.meta.url), { namedExports: exports });
stub('../lib/agents/hermesRuntime.js', { createHermesRuntime: ({profile}) => runtimes.get(profile) });
stub('./useHermesConnection.js', { useHermesConnection: ({runtime,onEvent,onConnectionState}) => { runtime.emit = onEvent; runtime.emitState = onConnectionState; const stateCallback = React.useRef(onConnectionState); stateCallback.current = onConnectionState; React.useEffect(() => { stateCallback.current('open'); }, [runtime]); return { ensureConnected: () => runtime.ensureConnected?.() ?? Promise.resolve() }; } });
const authEpochs = new Map(), authDenied = new Set(), authListeners = new Set();
const authKey = profile => profile ?? '';
const profileAuthorizationEpoch = profile => authEpochs.get(authKey(profile)) || 0;
const profileAuthorizationDenied = profile => authDenied.has(authKey(profile));
const clearProfileAuthorizationDenial = profile => authDenied.delete(authKey(profile));
const denyProfileAuthorization = profile => { const key = authKey(profile); authDenied.add(key); authEpochs.set(key, profileAuthorizationEpoch(key) + 1); for (const listener of authListeners) listener(key); };
const subscribeAuthorizationDenial = listener => { authListeners.add(listener); return () => authListeners.delete(listener); };
stub('./useHermesSessions.js', { profileAuthorizationEpoch, profileAuthorizationDenied, clearProfileAuthorizationDenial, denyProfileAuthorization, subscribeAuthorizationDenial, useHermesSessions: ({runtime, profile, onAuthenticatedRoster, onSessionDeleted}) => { React.useEffect(() => { onAuthenticatedRoster(profile, runtime.roster || []); }, [runtime, profile, onAuthenticatedRoster]); return ({ sessions: [], waitForPrefetchWrite: async () => {}, refreshSessions: () => runtime.refresh?.() ?? Promise.resolve(), removeSession: async id => { await runtime.sessions.delete(id); onSessionDeleted?.(profile, id); }, renameSession: (...args) => runtime.sessions.rename(...args) }); } });
const profileCatalog = [{ name: 'default', isDefault: true }, { name: 'b' }, { name: 'c' }];
stub('./useHermesProfiles.js', { useHermesProfiles: () => ({ profiles: profileCatalog }) });
stub('./useHermesModels.js', { useHermesModels: () => ({ switching: false, queued: false, models: {groups: []}, handleModelEvent() {}, settlePendingSwitch: async () => {} }) });
stub('./useNativeActivity.js', { useNativeActivity: () => ({}) });
stub('../lib/cache/localStore.js', { getLocalStore: () => ({}) });
stub('../lib/cache/hermesCache.js', { deleteTranscript: async () => {}, readTranscript: (...args) => readCachedTranscript(...args), writeTranscript: async (...args) => { writtenTranscripts.push(args); }, decideTranscriptSync: cached => cached ? syncDecision : 'replace', mergeTranscriptTail: (a,b) => [...a,...b] });
stub('../lib/cache/diagnostics.js', { markSync() {} });
const { useHermesChat: invokeHook } = await import('./useHermesChat.js');

function mount() {
  const internal = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const slots=[]; let index=0, effects=[], value, mounted=true, scheduled=false;
  const changed=(old,deps) => !old || !deps || !old.deps || deps.length !== old.deps.length || deps.some((v,i) => !Object.is(v,old.deps[i]));
  const schedule=() => { if (!scheduled) { scheduled=true; queueMicrotask(() => { scheduled=false; if(mounted) render(); }); } };
  const dispatcher={
    useRef(initial) { const i=index++; return slots[i] ||= {current:initial}; },
    useState(initial) { const i=index++; if (!(i in slots)) slots[i]=typeof initial==='function'?initial():initial; return [slots[i], v => { const next=typeof v==='function'?v(slots[i]):v; if (!Object.is(next,slots[i])) { slots[i]=next; schedule(); } }]; },
    useReducer(reducer, initial, init) { const i=index++; if (!(i in slots)) slots[i]=init?init(initial):initial; return [slots[i], action => { const next=reducer(slots[i],action); if (!Object.is(next,slots[i])) { slots[i]=next; schedule(); } }]; },
    useMemo(fn,deps) { const i=index++; if(changed(slots[i],deps)) slots[i]={deps,value:fn()}; return slots[i].value; },
    useCallback(fn,deps) { return this.useMemo(() => fn,deps); },
    useEffect(fn,deps) { const i=index++; const old=slots[i]; if(changed(old,deps)) effects.push(() => { old?.cleanup?.(); slots[i]={deps,cleanup:fn()}; }); },
  };
  function render() { index=0; effects=[]; const previous=internal.H; internal.H=dispatcher; try { value=invokeHook(); } finally { internal.H=previous; } effects.forEach(f=>f()); }
  render(); return { get value(){return value;}, unmount(){mounted=false; slots.forEach(s=>s?.cleanup?.());} };
}
function fixture() {
  const storage=new Map(); const oldWindow=globalThis.window; const oldReader=globalThis.FileReader;
  globalThis.FileReader=class { readAsDataURL(file) { file.arrayBuffer().then(bytes => { this.result=`data:${file.type};base64,${Buffer.from(bytes).toString('base64')}`; this.onload(); }); } };
  globalThis.window={localStorage:{getItem:k=>storage.get(k)??null,setItem:(k,v)=>storage.set(k,String(v)),removeItem:k=>storage.delete(k)}};
  const make = profile => { const rt={ descriptor:{profile}, onServerRequest:handler=>{rt.request=handler;return ()=>{}}, connectionState:'open', history:[], sessions:{ create:async()=>({session_id:'same',stored_session_id:'same'}), delete:async()=>{}, rename:async()=>{}, getLatestDescendant:async()=>null, resume:async id=>({session_id:id,stored_session_id:id,running:false}), get:async()=>({message_count:rt.history.length}), getMessages:async()=>({messages:rt.history}), usage:async()=>({}) }, prompt:{submit:async()=>{},submitImages:async()=>{}}, activity:{list:async()=>({subagents:[]})}, commands:{} }; const sessionMethods = rt.sessions; let fetch = sessionMethods.getMessages; Object.defineProperty(sessionMethods, 'getMessages', { get() { return async (id, opts) => { const result = await fetch(id, opts); return { session_id: id, profile: profile || 'default', ...result }; }; }, set(value) { fetch = value; } }); runtimes.set(profile,rt); return rt; };
  authEpochs.clear(); authDenied.clear(); writtenTranscripts = []; runtimes.clear(); const a=make(''), b=make('b'), c=make('c'); a.roster=[{id:'same'}]; b.roster=[{id:'B'},{id:'same'}]; c.roster=[{id:'same'}]; const h=mount();
  return {h,a,b,c,storage,close(){h.unmount(); globalThis.window=oldWindow; globalThis.FileReader=oldReader; readCachedTranscript=async()=>null; syncDecision='replace'; runtimes.clear();}};
}
const emit=(rt,type,payload={},session_id='same')=>rt.emit({type,payload,session_id});

test('failed manual selection exposes its retry target and clears it on profile change', async () => {
  const f = fixture();
  try {
    f.a.sessions.resume = async () => { throw Error('offline'); };
    await assert.rejects(f.h.value.resumeSession('wanted'), /offline/); await flush();
    assert.equal(f.h.value.selectionRetry, 'wanted');
    f.h.value.selectProfile('b'); await flush();
    assert.equal(f.h.value.selectionRetry, null);
  } finally { f.close(); }
});

test('latest preview appears before held lookup and clears the previous selection', async () => {
  const f = fixture(); const held = deferred();
  try {
    await flush(); f.a.history = [{ id: 1, role: 'assistant', content: 'old' }];
    await f.h.value.resumeSession('same'); await flush();
    f.a.sessions.getLatestDescendant = () => held.promise;
    f.a.sessions.getLatestMessages = async id => ({ session_id: id, profile: 'default', messages: [{ id: 2, role: 'user', content: 'question' }, { id: 3, role: 'assistant', content: 'answer' }] });
    const opening = f.h.value.resumeSession('next'); await flush();
    assert.equal(f.h.value.selectedSessionId, 'next');
    assert.equal(f.h.value.recentAnswer?.content, 'answer');
    assert.equal(f.h.value.state.messages.some(m => m.content === 'old'), false);
    held.resolve(null); await opening; await flush();
  } finally { held.resolve(null); f.close(); }
});

test('stale latest reads cannot appear after selection changes', async () => {
  const f = fixture(); const held = deferred(); const lookup = deferred();
  try {
    await flush();
    f.a.sessions.getLatestDescendant = () => lookup.promise;
    f.a.sessions.getLatestMessages = id => id === 'first' ? held.promise : Promise.resolve({ session_id: id, profile: 'default', messages: [{ id: 4, role: 'assistant', content: 'second' }] });
    const first = f.h.value.resumeSession('first'); await flush();
    const second = f.h.value.resumeSession('second'); await flush();
    held.resolve({ session_id: 'first', profile: 'default', messages: [{ id: 2, role: 'assistant', content: 'stale' }] }); await flush();
    assert.equal(f.h.value.selectedSessionId, 'second');
    assert.equal(f.h.value.recentAnswer?.content, 'second');
    lookup.resolve(null); await Promise.all([first, second]);
  } finally { held.resolve({}); lookup.resolve(null); f.close(); }
});

test('401 and 403 latest responses block the pending open', async () => {
  for (const status of [401, 403]) {
    const f = fixture(); const lookup = deferred();
    try {
      await flush(); f.a.sessions.getLatestDescendant = () => lookup.promise;
      f.a.sessions.getLatestMessages = async () => { throw Error(`${status}: denied`); };
      const opening = f.h.value.resumeSession('private').catch(error => error); await flush();
      assert.equal(f.h.value.unverifiedOwner, true);
      assert.equal(f.h.value.recentAnswer, null);
      lookup.resolve(null);
      assert.equal(await opening, null);
    } finally { lookup.resolve(null); f.close(); }
  }
});

test('late preview denial during overflow refresh blocks fallback and canonical publication', async () => {
  for (const fallback of [true, false]) {
    const f = fixture(); const first = deferred(); const final = deferred(); const denied = deferred();
    try {
      await flush(); let calls = 0;
      f.a.sessions.getLatestMessages = () => denied.promise;
      f.a.sessions.getMessages = () => ++calls === 1 ? first.promise : final.promise;
      f.a.sessions.resume = async id => ({ session_id: id, stored_session_id: id, messages: [{ role: 'assistant', content: 'rpc secret' }] });
      const opening = f.h.value.resumeSession('same').catch(error => error); await flush();
      for (let i = 0; i < 130; i++) emit(f.a, 'message.interim', { text: 'event' });
      if (fallback) first.reject(Error('offline')); else first.resolve({ messages: [] });
      await flush();
      assert.equal(calls, 2);
      denied.reject(Error('403: denied')); await flush();
      if (fallback) final.reject(Error('offline')); else final.resolve({ messages: [{ id: 7, role: 'assistant', content: 'secret history' }] });
      assert.equal(await opening, null); await flush();
      assert.equal(f.h.value.unverifiedOwner, true);
      assert.equal(f.h.value.draft, '');
      assert.ok(!JSON.stringify(f.h.value.state.messages).match(/secret history|rpc secret/));
      assert.ok(!JSON.stringify(writtenTranscripts).match(/secret history|rpc secret/));
      await assert.rejects(f.h.value.sendMessage('blocked'));
    } finally { first.resolve({ messages: [] }); final.resolve({ messages: [] }); f.close(); }
  }
});

test('removing active session clears selection and reading without disturbing a newer selection', async () => {
  for (const newer of [false, true]) {
    const f = fixture(); const deletion = deferred(); const lookup = deferred();
    try {
      await flush(); await f.h.value.resumeSession('same'); await flush();
      f.a.sessions.delete = () => deletion.promise;
      const removing = f.h.value.removeSession('same');
      if (newer) {
        f.a.sessions.getLatestDescendant = () => lookup.promise;
        f.a.sessions.getLatestMessages = async id => ({ session_id: id, profile: 'default', messages: [{ id: 1, role: 'assistant', content: 'B answer' }] });
        void f.h.value.resumeSession('B'); await flush();
      }
      deletion.resolve(); await removing; await flush();
      assert.equal(f.h.value.selectedSessionId, newer ? 'B' : null);
      if (newer) assert.equal(f.h.value.recentAnswer?.content, 'B answer');
      else { assert.equal(f.h.value.readingToken, null); assert.equal(f.h.value.selectionRetry, null); }
    } finally { deletion.resolve(); lookup.resolve(null); await flush(); f.close(); }
  }
});

test('handshake and origin events preserve destination preview and reading token', async () => {
  const f = fixture(); const lookup = deferred();
  try {
    await flush(); await f.h.value.resumeSession('same'); await flush();
    f.a.sessions.getLatestDescendant = () => lookup.promise;
    f.a.sessions.getLatestMessages = async id => ({ session_id: id, profile: 'default', messages: [{ id: 1, role: 'assistant', content: 'answer B' }] });
    const opening = f.h.value.resumeSession('B');
    f.a.emitState('connecting'); f.a.emitState('open'); emit(f.a, 'message.interim', { text: 'A' });
    await flush();
    assert.equal(f.h.value.recentAnswer?.content, 'answer B');
    const token = f.h.value.readingToken;
    assert.equal(f.h.value.readingTokenIsCurrent(token), true);
    lookup.resolve(null); await opening; await flush();
    assert.equal(f.h.value.readingTokenIsCurrent(token), true);
    f.a.emitState('closed'); await flush();
    assert.equal(f.h.value.readingTokenIsCurrent(token), false);
  } finally { lookup.resolve(null); f.close(); }
});

test('refreshing a memory preview keeps the full passive history', async () => {
  const f = fixture(); const lookup = deferred(); const fresh = deferred();
  try {
    await flush(); f.h.value.selectProfile('b'); await flush();
    f.b.history = [{ id: 1, role: 'assistant', content: 'saved answer' }];
    await f.h.value.resumeSession('B'); await flush();
    f.b.sessions.getLatestDescendant = () => lookup.promise;
    f.b.sessions.getLatestMessages = () => fresh.promise;
    const opening = f.h.value.resumeSession('B'); await flush();
    assert.deepEqual(f.h.value.transcriptPreview?.messages.map(row => row.content), ['saved answer']);
    fresh.resolve({ session_id: 'B', profile: 'b', messages: [{ id: 2, role: 'assistant', content: 'fresh answer' }] });
    await flush();
    assert.equal(f.h.value.recentAnswer?.content, 'fresh answer');
    assert.deepEqual(f.h.value.transcriptPreview?.messages.map(row => row.content), ['saved answer']);
    lookup.resolve(null); await opening;
  } finally { fresh.resolve({}); lookup.resolve(null); f.close(); }
});

test('preview denial clears the active profile before and after resume', async () => {
  for (const afterResume of [false, true]) {
    const f = fixture(); const hold = deferred(); const denied = deferred();
    try {
      await flush(); await f.h.value.resumeSession('same'); await flush();
      f.h.value.updateDraft('private A'); await flush();
      const owner = f.h.value.attachmentOwner;
      f.a.sessions.getLatestMessages = () => denied.promise;
      if (afterResume) f.a.sessions.getMessages = () => hold.promise;
      else f.a.sessions.getLatestDescendant = () => hold.promise;
      const opening = f.h.value.resumeSession('B').catch(error => error); await flush();
      denied.reject(Error('403: denied')); await flush();
      hold.resolve(afterResume ? { messages: [] } : null);
      assert.equal(await opening, null); await flush();
      assert.equal(f.h.value.selectedSessionId, null);
      assert.equal(f.h.value.selectionRetry, 'B');
      assert.equal(f.h.value.unverifiedOwner, true);
      assert.equal(f.h.value.draft, '');
      assert.notEqual(f.h.value.attachmentOwner, owner);
    } finally { hold.resolve(null); f.close(); }
  }
});

test('denied selection cannot automatically rebind the prior owner', async () => {
  const f = fixture(); const lookup = deferred(); const rebound = deferred();
  try {
    await flush(); await f.h.value.resumeSession('same'); await flush();
    f.h.value.updateDraft('draft A'); await flush();
    f.a.connectionState = 'closed'; f.a.emitState('closed'); await flush();
    f.a.sessions.getLatestDescendant = id => id === 'B' ? lookup.promise : Promise.resolve(null);
    f.a.sessions.getLatestMessages = async () => { throw Error('403: denied'); };
    f.a.sessions.resume = id => id === 'same' ? rebound.promise : Promise.resolve({ session_id: id, stored_session_id: id });
    const opening = f.h.value.resumeSession('B').catch(error => error); await flush();
    f.a.connectionState = 'open'; f.a.emitState('open');
    lookup.resolve(null); await opening; await flush();
    assert.equal(f.h.value.selectionRetry, 'B');
    assert.equal(f.h.value.unverifiedOwner, true);
    await assert.rejects(f.h.value.sendMessage('draft A'));
    rebound.resolve({ session_id: 'same', stored_session_id: 'same' }); await flush();
    assert.equal(f.h.value.state.storedSessionId, null);
    assert.equal(f.h.value.draft, '');
    assert.equal(f.h.value.selectionRetry, 'B');
    assert.equal(f.h.value.unverifiedOwner, true);
  } finally { lookup.resolve(null); rebound.resolve({ session_id: 'same', stored_session_id: 'same' }); f.close(); }
});

test('redirected selection clears the requested identity and its reading token', async () => {
  const f = fixture(); const lookup = deferred(); const history = deferred();
  try {
    await flush();
    f.a.sessions.getLatestDescendant = () => lookup.promise;
    f.a.sessions.getLatestMessages = async id => ({ session_id: id, profile: 'default', messages: [{ id: 1, role: 'assistant', content: 'B' }] });
    f.a.sessions.getMessages = () => history.promise;
    const opening = f.h.value.resumeSession('B'); await flush();
    const token = f.h.value.readingToken;
    assert.equal(f.h.value.readingTokenIsCurrent(token), true);
    lookup.resolve({ session_id: 'tip' }); await flush();
    assert.equal(f.h.value.selectedSessionId, null);
    assert.equal(f.h.value.readingTokenIsCurrent(token), false);
    history.resolve({ messages: [] }); await opening;
  } finally { lookup.resolve(null); history.resolve({ messages: [] }); f.close(); }
});

test('authoritative history replaces a conflicting latest preview and cache', async () => {
  const f = fixture(); const lookup = deferred();
  try {
    await flush();
    readCachedTranscript = async () => ({ messages: [{ id: 1, role: 'assistant', content: 'cached' }], canonicalCount: 1, lastMessageId: 1 });
    syncDecision = 'skip';
    f.a.sessions.getLatestDescendant = () => lookup.promise;
    f.a.sessions.getLatestMessages = async id => ({ session_id: id, profile: 'default', messages: [{ id: 2, role: 'assistant', content: 'preview' }] });
    f.a.history = [{ id: 3, role: 'assistant', content: 'authoritative' }];
    const opening = f.h.value.resumeSession('next'); await flush();
    assert.equal(f.h.value.recentAnswer?.content, 'preview');
    lookup.resolve(null); await opening; await flush();
    assert.equal(f.h.value.recentAnswer, null);
    assert.equal(f.h.value.state.messages.at(-1)?.content, 'authoritative');
  } finally { lookup.resolve(null); f.close(); }
});

test('cold resume accepts matching session key and hydrates the selected session', async () => {
  const f = fixture();
  try {
    await flush();
    f.a.sessions.resume = async () => ({ session_id: 'live-selected', session_key: 'selected', resumed: 'selected', info: { lazy: true } });
    f.a.history = [{ id: 1, role: 'assistant', content: 'Selected history' }];
    await f.h.value.resumeSession('selected');
    await flush();
    assert.equal(f.h.value.state.storedSessionId, 'selected');
    assert.equal(f.h.value.state.messages.at(-1)?.content, 'Selected history');
    assert.equal(f.h.value.unverifiedOwner, false);
  } finally { f.close(); }
});

test('cold resume rejects conflicting or incomplete identity evidence', async () => {
  for (const result of [
    { session_id: 'live', session_key: 'selected' },
    { session_id: 'live', session_key: 'selected', resumed: 'other' },
    { session_id: ' live', session_key: 'selected', resumed: 'selected' },
    { session_id: 'live', session_key: 'selected', resumed: 'selected', stored_session_id: null },
    { session_id: 'live', session_key: 'selected', resumed: 'selected', stored_session_id: 'selected', info: { stored_session_id: 'other' } },
    { session_id: 'live', session_key: 'selected', resumed: 'selected', profile: 'default', info: { profile_name: 'other' } },
  ]) {
    const f = fixture();
    try {
      await flush();
      let reads = 0;
      f.a.sessions.resume = async () => result;
      f.a.sessions.getMessages = async () => { reads++; return { messages: [] }; };
      await f.h.value.resumeSession('selected');
      await flush();
      assert.equal(f.h.value.unverifiedOwner, true);
      assert.equal(reads, 0);
    } finally { f.close(); }
  }
});

test('live rotation settles captured send and busy actions once', async()=>{ for(const action of ['sendMessage','queueMessage','steerMessage']) { const f=fixture(); try { await flush(); await f.h.value.resumeSession('same'); await flush(); if(action!=='sendMessage') { emit(f.a,'session.info',{running:true}); await flush(); } f.h.value.updateDraft('sent'); await flush(); const d=deferred(); let calls=0; f.a.prompt.submit=()=>{calls++;return d.promise}; f.a.sessions.steer=()=>{calls++;return d.promise}; const context={files:0,processing:0,recording:false,liveVoiceActive:false,disabled:false,offline:false,pasteBlocked:false}; const sending=f.h.value[action]('sent',action==='sendMessage'?[]:context).catch(e=>e); await flush(); f.a.sessions.resume=async()=>({session_id:'rotated',stored_session_id:'same',running:true}); await f.h.value.resumeSession('same',{reconnect:true}); await flush(); d.resolve({status:'queued'}); await sending; await flush(); assert.equal(calls,1,action); assert.equal(f.h.value.draft,'',action); } finally {f.close();} } });

test('events received after binding survive delayed empty history', async()=>{ const f=fixture(); const history=deferred(); try { await flush(); await f.h.value.resumeSession('same'); await flush(); f.a.sessions.getMessages=()=>history.promise; const opening=f.h.value.resumeSession('same',{reconnect:true}); await flush(); emit(f.a,'message.interim',{text:'interim'}); emit(f.a,'tool.start',{tool_id:'hydration-tool',name:'lookup'}); await flush(); history.resolve({messages:[]}); await opening; await flush(); assert.ok(f.h.value.state.messages.some(m=>m.content==='interim')); assert.ok(f.h.value.state.tools.some(t=>t.tool_id==='hydration-tool')); } finally {history.resolve({messages:[]});f.close();} });

test('old live events are excluded and rebound events count as submission evidence', async()=>{ const f=fixture(); try { await flush(); await f.h.value.resumeSession('same'); await flush(); f.h.value.updateDraft('sent'); await flush(); const d=deferred(); f.a.prompt.submit=()=>d.promise; const sending=f.h.value.sendMessage('sent').catch(e=>e); await flush(); f.a.sessions.resume=async()=>({session_id:'rotated',stored_session_id:'same',running:false}); await f.h.value.resumeSession('same',{reconnect:true}); await flush(); emit(f.a,'message.interim',{text:'stale'},'same'); emit(f.a,'message.interim',{text:'rebound'},'rotated'); await flush(); const error=Error('refused'); error.code=4002; d.reject(error); assert.equal((await sending).code,'HERMES_SUBMISSION_UNKNOWN'); await flush(); assert.ok(!f.h.value.state.messages.some(m=>m.content==='stale')); assert.ok(f.h.value.state.messages.some(m=>m.content==='rebound')); assert.equal(f.h.value.draft,''); } finally {f.close();} });

test('first binding keeps events received during delayed hydration', async()=>{ const f=fixture(); const history=deferred(); try { await flush(); f.a.sessions.getMessages=()=>history.promise; const opening=f.h.value.resumeSession('same'); await flush(); emit(f.a,'message.interim',{text:'first event'}); emit(f.a,'tool.start',{tool_id:'first-tool'}); await flush(); history.resolve({messages:[]}); await opening; await flush(); assert.ok(f.h.value.state.messages.some(m=>m.content==='first event')); assert.ok(f.h.value.state.tools.some(t=>t.tool_id==='first-tool')); } finally {history.resolve({messages:[]});f.close();} });

test('previous tool after empty reconnect cannot make rejected image submission uncertain', async()=>{ const f=fixture(); try { await flush(); await f.h.value.resumeSession('same'); await flush(); emit(f.a,'message.start'); emit(f.a,'tool.start',{tool_id:'old'}); emit(f.a,'message.complete',{text:'done'}); await flush(); await f.h.value.resumeSession('same',{reconnect:true}); await flush(); f.h.value.updateDraft('image'); await flush(); const d=deferred(); f.a.prompt.submitImages=()=>d.promise; const image=extractPastedImages({files:[new File(['x'],'x.png',{type:'image/png'})]}).files[0]; const sending=f.h.value.sendMessage('image',[image]).catch(e=>e); await flush(); emit(f.a,'tool.complete',{tool_id:'old',result:'done'}); await flush(); const error=Error('rejected'); error.code=4017; d.reject(error); assert.equal((await sending).code,4017); await flush(); assert.equal(f.h.value.draft,'image'); assert.equal(f.h.value.state.running,false); } finally {f.close();} });

test('repeated identical captions and unrelated final text retain separate recovery evidence', async()=>{ const f=fixture(); try { await flush(); await f.h.value.resumeSession('same'); await flush(); f.h.value.updateDraft('same caption'); await flush(); const d=deferred(); f.a.prompt.submit=()=>d.promise; const sending=f.h.value.sendMessage('same caption').catch(e=>e); await flush(); emit(f.a,'message.interim',{text:'common partial'}); await flush(); d.reject(Error('lost')); await sending; await flush(); f.a.history=[{id:1,role:'user',content:'same caption'},{id:2,role:'assistant',content:'common unrelated'},{id:3,role:'user',content:'same caption'},{id:4,role:'assistant',content:'different final'}]; await f.h.value.resumeSession('same',{reconnect:true}); await flush(); await f.h.value.resumeSession('same',{reconnect:true}); await flush(); assert.deepEqual(f.h.value.state.messages.filter(m=>!m.recovery).map(m=>m.id),[1,2,3,4]); assert.deepEqual(f.h.value.state.messages.filter(m=>m.recovery).map(m=>m.content),['same caption','common partial']); } finally {f.close();} });

test('rebound activity during hydration counts before a definite refusal', async()=>{ const f=fixture(); const history=deferred(); try { await flush(); await f.h.value.resumeSession('same'); await flush(); f.h.value.updateDraft('sent'); await flush(); const d=deferred(); f.a.prompt.submit=()=>d.promise; const sending=f.h.value.sendMessage('sent').catch(e=>e); await flush(); f.a.sessions.resume=async()=>({session_id:'rotated',stored_session_id:'same',running:false}); f.a.sessions.getMessages=()=>history.promise; const opening=f.h.value.resumeSession('same',{reconnect:true}); await flush(); emit(f.a,'message.interim',{text:'rebound'},'rotated'); await flush(); const error=Error('refused'); error.code=4002; d.reject(error); history.resolve({messages:[]}); await opening; assert.equal((await sending).code,'HERMES_SUBMISSION_UNKNOWN'); await flush(); assert.equal(f.h.value.draft,''); assert.ok(f.h.value.state.messages.some(m=>m.content==='rebound')); } finally {history.resolve({messages:[]});f.close();} });

test('terminal before bind defeats a stale running snapshot', async()=>{ const f=fixture(); const resumed=deferred(); try { await flush(); await f.h.value.resumeSession('same'); await flush(); f.a.sessions.resume=()=>resumed.promise; const opening=f.h.value.resumeSession('same',{reconnect:true}); await flush(); emit(f.a,'message.complete',{text:'done'}); await flush(); resumed.resolve({session_id:'same',stored_session_id:'same',running:true}); await opening; await flush(); assert.equal(f.h.value.state.running,false); } finally {resumed.resolve({session_id:'same',stored_session_id:'same',running:true});f.close();} });

test('delayed origin cache cannot paint destination or enter its payload', async()=>{ const f=fixture(); const cached=deferred(); try { await flush(); readCachedTranscript=(_store,id)=>id==='same'?cached.promise:Promise.resolve(null); const opening=f.h.value.resumeSession('same'); await flush(); await f.h.value.resumeSession('other'); await flush(); cached.resolve({title:'origin title',messages:[{id:1,role:'user',content:'origin caption'}]}); await opening; await flush(); assert.equal(f.h.value.state.storedSessionId,'other'); assert.ok(!JSON.stringify(f.h.value.state.messages).includes('origin caption')); assert.notEqual(f.h.value.state.title,'origin title'); const calls=[]; f.a.prompt.submit=async(...args)=>calls.push(args); f.h.value.updateDraft('destination only'); await flush(); await f.h.value.sendMessage('destination only'); assert.deepEqual(calls,[['other','destination only']]); } finally {cached.resolve(null);f.close();} });

test('superseded reconnect cannot invalidate a newer same-owner rebind', async()=>{ const f=fixture(); const first=deferred(); try { await flush(); await f.h.value.resumeSession('same'); await flush(); f.h.value.updateDraft('sent'); await flush(); const receipt=deferred(); f.a.prompt.submit=()=>receipt.promise; const sending=f.h.value.sendMessage('sent').catch(e=>e); await flush(); let count=0; f.a.sessions.resume=()=>++count===1?first.promise:Promise.resolve({session_id:'rotated',stored_session_id:'same',running:false}); const older=f.h.value.resumeSession('same',{reconnect:true}); await flush(); const newer=f.h.value.resumeSession('same',{reconnect:true}); await newer; await flush(); first.resolve({session_id:'same',stored_session_id:'same',running:false}); await older; receipt.resolve(); await sending; await flush(); assert.equal(f.h.value.state.liveSessionId,'rotated'); assert.equal(f.h.value.draft,''); } finally {first.resolve({session_id:'same',stored_session_id:'same',running:false});f.close();} });

test('profile switch reads target new draft even with same session IDs', async()=>{ const f=fixture(); try { await flush(); f.h.value.updateDraft('A draft'); await flush(); f.h.value.selectProfile('b'); await flush(); f.h.value.updateDraft('B draft'); await flush(); f.h.value.selectProfile(''); await flush(); assert.equal(f.h.value.draft,'A draft'); f.h.value.selectProfile('b'); await flush(); assert.equal(f.h.value.draft,'B draft'); } finally {f.close();} });

test('auto-created submission consumes original new draft after success and deletion', async()=>{ const f=fixture(); try { await flush(); f.h.value.updateDraft('sent'); await flush(); await f.h.value.sendMessage('sent'); await flush(); await f.h.value.removeSession('same'); await flush(); assert.equal(f.h.value.draft,''); assert.equal(f.storage.get('workdash.hermes.chat.draft:new'),undefined); } finally {f.close();} });

test('uncertain evidence survives empty same-session reconnect without remaining busy', async()=>{ const f=fixture(); try { await flush(); await f.h.value.resumeSession('same'); await flush(); f.h.value.updateDraft('sent'); await flush(); const d=deferred(); f.a.prompt.submit=()=>d.promise; const sending=f.h.value.sendMessage('sent').catch(e=>e); await flush(); emit(f.a,'tool.complete',{tool_id:'new',name:'lookup',result:'done'}); emit(f.a,'message.interim',{text:'partial'}); await flush(); d.reject(Error('lost')); await sending; await flush(); await f.h.value.resumeSession('same',{reconnect:true,afterDisconnect:true}); await flush(); assert.equal(f.h.value.state.running,false); assert.equal(f.h.value.state.messages.filter(m=>m.role==='user').length,1); assert.ok(f.h.value.state.messages.some(m=>m.content==='partial')); assert.equal(f.h.value.state.tools.length,1); } finally {f.close();} });

test('deleted session events cannot paint an unbound view', async()=>{ const f=fixture(); try { await flush(); await f.h.value.resumeSession('same'); await flush(); await f.h.value.removeSession('same'); await flush(); emit(f.a,'message.interim',{text:'late'}); emit(f.a,'tool.complete',{tool_id:'late'}); await flush(); assert.equal(f.h.value.state.running,false); assert.deepEqual(f.h.value.state.messages,[]); assert.deepEqual(f.h.value.state.tools,[]); } finally {f.close();} });

test('prior tool completion updates its original turn without making rejected image turn evidence', async()=>{ const f=fixture(); try { await flush(); await f.h.value.resumeSession('same'); await flush(); emit(f.a,'message.start'); emit(f.a,'tool.start',{tool_id:'old',name:'lookup'}); emit(f.a,'message.complete',{text:'done'}); await flush(); f.h.value.updateDraft('image'); await flush(); const d=deferred(); f.a.prompt.submitImages=()=>d.promise; const image=extractPastedImages({files:[new File(['x'],'x.png',{type:'image/png'})]}).files[0]; const sending=f.h.value.sendMessage('image',[image]).catch(e=>e); await flush(); emit(f.a,'tool.complete',{tool_id:'old',result:'finished'}); await flush(); const error=Error('rejected'); error.code=4017; d.reject(error); assert.equal((await sending).code,4017); await flush(); assert.equal(f.h.value.state.tools[0].status,'complete'); assert.equal(f.h.value.state.running,false); assert.equal(f.h.value.state.messages.filter(m=>m.role==='user').length,0); assert.equal(canonicalRefreshEligible({state:f.h.value.state,runtime:f.a,liveSessionId:'same',storedSessionId:'same'}),true); } finally {f.close();} });

test('timeout consumes new-chat origin while retaining edits made during submission', async()=>{ const f=fixture(); try { await flush(); f.h.value.updateDraft('sent'); await flush(); const d=deferred(); f.a.prompt.submit=()=>d.promise; const sending=f.h.value.sendMessage('sent').catch(e=>e); await flush(); d.reject(Error('lost')); assert.equal((await sending).code,'HERMES_SUBMISSION_UNKNOWN'); await flush(); await f.h.value.removeSession('same'); await flush(); assert.equal(f.h.value.draft,''); assert.equal(f.storage.get('workdash.hermes.chat.draft:new'),undefined); f.h.value.updateDraft('first'); await flush(); const next=deferred(); f.a.prompt.submit=()=>next.promise; const sending2=f.h.value.sendMessage('first'); await flush(); f.h.value.updateDraft('newer'); await flush(); next.resolve(); await sending2; await flush(); assert.equal(f.h.value.draft,'newer'); await f.h.value.removeSession('same'); await flush(); assert.equal(f.h.value.draft,''); } finally {f.close();} });

test('pending deletion from another profile cannot reset the current session', async()=>{ const f=fixture(); try { await flush(); await f.h.value.resumeSession('same'); await flush(); const deletion=deferred(); f.a.sessions.delete=()=>deletion.promise; const removing=f.h.value.removeSession('same'); f.h.value.selectProfile('b'); await flush(); await f.h.value.resumeSession('same'); await flush(); f.h.value.updateDraft('B edit'); await flush(); deletion.resolve(); await removing; await flush(); assert.equal(f.h.value.profile,'b'); assert.equal(f.h.value.state.liveSessionId,'same'); assert.equal(f.h.value.draft,'B edit'); assert.equal(f.storage.get('workdash.hermes.chat.draft:profile:b:same'),'B edit'); } finally {f.close();} });

test('reconnect reconciles observed rows with canonical history without duplication or crossing sessions', async()=>{ const f=fixture(); try { await flush(); await f.h.value.resumeSession('same'); await flush(); f.h.value.updateDraft('sent'); await flush(); const d=deferred(); f.a.prompt.submit=()=>d.promise; const sending=f.h.value.sendMessage('sent').catch(e=>e); await flush(); emit(f.a,'message.interim',{text:'answer'}); await flush(); d.reject(Error('lost')); await sending; await flush(); f.a.history=[{id:1,role:'user',content:'sent'},{id:2,role:'assistant',content:'answer'}]; await f.h.value.resumeSession('same',{reconnect:true,afterDisconnect:true}); await flush(); assert.equal(f.h.value.state.messages.filter(m=>!m.recovery && m.content==='sent').length,1); assert.equal(f.h.value.state.messages.filter(m=>!m.recovery && m.content==='answer').length,1); assert.equal(f.h.value.state.messages.filter(m=>m.recovery).length,2); f.a.history=[]; await f.h.value.resumeSession('other'); await flush(); assert.equal(f.h.value.state.messages.length,0); } finally {f.close();} });

test('return to originating profile while deletion is pending resets only the deleted binding', async()=>{ const f=fixture(); try { await flush(); await f.h.value.resumeSession('same'); await flush(); const d=deferred(); f.a.sessions.delete=()=>d.promise; const removing=f.h.value.removeSession('same'); f.h.value.selectProfile('b'); await flush(); f.h.value.selectProfile(''); await flush(); await f.h.value.resumeSession('same'); await flush(); d.resolve(); await removing; await flush(); assert.equal(f.h.value.state.liveSessionId,null); } finally {f.close();} });

test('storage failures cannot restore submitted draft after deletion', async()=>{ const f=fixture(); try { await flush(); f.h.value.updateDraft('sent'); await flush(); window.localStorage.removeItem=()=>{ throw Error('blocked'); }; await f.h.value.sendMessage('sent'); await flush(); await f.h.value.removeSession('same'); await flush(); assert.equal(f.h.value.draft,''); } finally {f.close();} });

test('auto-created rejected draft is moved once and consumed on retry', async()=>{ const f=fixture(); try { await flush(); f.h.value.updateDraft('caption'); await flush(); const e=Error('refused'); e.code=4002; f.a.prompt.submit=async()=>{throw e}; await f.h.value.sendMessage('caption').catch(()=>{}); await flush(); f.a.prompt.submit=async()=>{}; await f.h.value.sendMessage('caption'); await flush(); await f.h.value.removeSession('same'); await flush(); assert.equal(f.h.value.draft,''); } finally { f.close(); } });

test('reconnect before acknowledgement keeps ownership and evidence', async()=>{ for (const outcome of ['accepted','timeout','refused']) { const f=fixture(); try { await flush(); await f.h.value.resumeSession('same'); await flush(); f.h.value.updateDraft('sent'); await flush(); const d=deferred(); f.a.prompt.submit=()=>d.promise; const sending=f.h.value.sendMessage('sent').catch(e=>e); await flush(); emit(f.a,'message.interim',{text:'partial'}); await flush(); await f.h.value.resumeSession('same',{reconnect:true,afterDisconnect:true}); await flush(); if(outcome==='accepted') d.resolve(); else { const e=Error('lost'); if(outcome==='refused') e.code=4002; d.reject(e); } await sending; await flush(); assert.equal(f.h.value.draft,'',outcome); assert.equal(f.h.value.state.messages.filter(m=>m.role==='user').length,1,outcome); assert.ok(f.h.value.state.messages.some(m=>m.content==='partial'),outcome); if(outcome!=='accepted') { assert.equal(f.h.value.state.running,false,outcome); assert.match(f.h.value.commandNotice,/unknown/i,outcome); } } finally { f.close(); } } });

test('reconnect twice reconciles partial assistant with final canonical answer', async()=>{ const f=fixture(); try { await flush(); await f.h.value.resumeSession('same'); await flush(); f.h.value.updateDraft('sent'); await flush(); const d=deferred(); f.a.prompt.submit=()=>d.promise; const sending=f.h.value.sendMessage('sent').catch(e=>e); await flush(); emit(f.a,'message.interim',{text:'partial'}); await flush(); d.reject(Error('lost')); await sending; await flush(); f.a.history=[{id:1,role:'user',content:'sent'},{id:2,role:'assistant',content:'partial final'}]; await f.h.value.resumeSession('same',{reconnect:true,afterDisconnect:true}); await flush(); await f.h.value.resumeSession('same',{reconnect:true,afterDisconnect:true}); await flush(); assert.deepEqual(f.h.value.state.messages.filter(m=>!m.recovery).map(m=>m.content),['sent','partial final']); assert.deepEqual(f.h.value.state.messages.filter(m=>m.recovery).map(m=>m.content),['sent','partial']); } finally { f.close(); } });

test('reconnect before definite rejection restores the same editable draft', async()=>{ const f=fixture(); try { await flush(); await f.h.value.resumeSession('same'); await flush(); f.h.value.updateDraft('caption'); await flush(); const d=deferred(); f.a.prompt.submitImages=()=>d.promise; const image=extractPastedImages({files:[new File(['x'],'x.png',{type:'image/png'})]}).files[0]; const sending=f.h.value.sendMessage('caption',[image]).catch(e=>e); await flush(); await f.h.value.resumeSession('same',{reconnect:true,afterDisconnect:true}); await flush(); const e=Error('refused'); e.code=4017; d.reject(e); assert.equal((await sending).code,4017); await flush(); assert.equal(f.h.value.draft,'caption'); assert.equal(f.h.value.state.messages.length,0); assert.equal(f.h.value.state.running,false); } finally { f.close(); } });

test('reconnect before busy queue and steer acknowledgements retains newer edits', async()=>{ for(const action of ['queueMessage','steerMessage']) { const f=fixture(); try { await flush(); await f.h.value.resumeSession('same'); await flush(); emit(f.a,'session.info',{running:true}); await flush(); f.h.value.updateDraft('sent'); await flush(); const d=deferred(); f.a.prompt.submit=()=>d.promise; f.a.sessions.steer=()=>d.promise; const context={files:0,processing:0,recording:false,liveVoiceActive:false,disabled:false,offline:false,pasteBlocked:false}; const sending=f.h.value[action]('sent',context); await flush(); await f.h.value.resumeSession('same',{reconnect:true}); await flush(); f.h.value.updateDraft('newer'); await flush(); d.resolve({status:'queued'}); assert.equal((await sending).kind,'accepted'); await flush(); assert.equal(f.h.value.draft,'newer'); } finally {f.close();} } });

test('acknowledgement during reconnect waits for same-session hydration', async()=>{ for (const outcome of ['accepted','timeout']) { const f=fixture(); const resumed=deferred(); try { await flush(); await f.h.value.resumeSession('same'); await flush(); f.h.value.updateDraft('sent'); await flush(); const d=deferred(); f.a.prompt.submit=()=>d.promise; const sending=f.h.value.sendMessage('sent').catch(e=>e); await flush(); emit(f.a,'message.interim',{text:'partial'}); await flush(); f.a.sessions.resume=()=>resumed.promise; const opening=f.h.value.resumeSession('same',{reconnect:true,afterDisconnect:true}); await flush(); if(outcome==='accepted') d.resolve(); else d.reject(Error('lost')); await flush(); resumed.resolve({session_id:'same',stored_session_id:'same',running:false}); await opening; await sending; await flush(); assert.equal(f.h.value.draft,'',outcome); assert.equal(f.h.value.state.messages.filter(m=>m.role==='user').length,1,outcome); assert.ok(f.h.value.state.messages.some(m=>m.content==='partial'),outcome); if(outcome==='timeout') assert.match(f.h.value.commandNotice,/unknown/i); } finally { resumed.resolve({session_id:'same',stored_session_id:'same',running:false}); f.close(); } } });

test('rejection after auto-create retains newer edit without leaving a duplicate new-chat draft', async()=>{ const f=fixture(); try { await flush(); f.h.value.updateDraft('caption'); await flush(); const d=deferred(); f.a.prompt.submit=()=>d.promise; const sending=f.h.value.sendMessage('caption').catch(e=>e); await flush(); f.h.value.updateDraft('newer'); await flush(); const e=Error('refused'); e.code=4002; d.reject(e); await sending; await flush(); assert.equal(f.h.value.draft,'newer'); await f.h.value.removeSession('same'); await flush(); assert.equal(f.h.value.draft,''); } finally { f.close(); } });

test('reconnect to a different stored owner detaches the origin draft and attachment owner', async()=>{ const f=fixture(); try { await flush(); f.a.sessions.resume=async id=>({session_id:id,stored_session_id:id,running:false}); await f.h.value.resumeSession('same'); await flush(); f.h.value.updateDraft('origin caption'); await flush(); const owner=f.h.value.attachmentOwner; f.a.sessions.resume=async()=>({session_id:'same',stored_session_id:'other',running:false}); await f.h.value.resumeSession('same',{reconnect:true}); await flush(); assert.notEqual(f.h.value.attachmentOwner,owner); assert.equal(f.h.value.draft,''); assert.equal(f.h.value.state.storedSessionId,'other'); f.a.sessions.resume=async id=>({session_id:id,stored_session_id:id,running:false}); await f.h.value.resumeSession('same'); await flush(); assert.equal(f.h.value.draft,'origin caption'); } finally {f.close();} });

test('missing stored identity does not prove reconnect ownership', async()=>{ const f=fixture(); try { await flush(); f.a.sessions.resume=async id=>({session_id:id,stored_session_id:id,running:false}); await f.h.value.resumeSession('same'); await flush(); f.h.value.updateDraft('origin caption'); await flush(); const owner=f.h.value.attachmentOwner; f.a.sessions.resume=async()=>({session_id:'same',running:false}); await f.h.value.resumeSession('same',{reconnect:true}); await flush(); assert.notEqual(f.h.value.attachmentOwner,owner); assert.equal(f.h.value.draft,''); } finally {f.close();} });

test('verified stored owner survives live rotation but conflicting identities detach', async()=>{ const f=fixture(); try { await flush(); await f.h.value.resumeSession('same'); await flush(); f.h.value.updateDraft('origin'); await flush(); const owner=f.h.value.attachmentOwner; f.a.sessions.resume=async()=>({session_id:'rotated',stored_session_id:'same',running:false}); await f.h.value.resumeSession('same',{reconnect:true}); await flush(); assert.equal(f.h.value.attachmentOwner,owner); assert.equal(f.h.value.draft,'origin'); f.a.sessions.resume=async()=>({session_id:'rotated',stored_session_id:'same',info:{stored_session_id:'other'},running:false}); await f.h.value.resumeSession('same',{reconnect:true}); await flush(); assert.notEqual(f.h.value.attachmentOwner,owner); assert.equal(f.h.value.draft,''); assert.equal(f.h.value.unverifiedOwner,true); } finally { f.close(); } });

test('explicit stored identity rejects conflicting profile evidence', async()=>{ const f=fixture(); try { await flush(); f.h.value.selectProfile('b'); await flush(); f.b.sessions.resume=async()=>({session_id:'live',stored_session_id:'same',profile:'other'}); await f.h.value.resumeSession('same'); await flush(); assert.equal(f.h.value.unverifiedOwner,true); assert.equal(f.h.value.state.storedSessionId,null); } finally { f.close(); } });

test('delayed origin screenshot cannot enter a destination submission', async()=>{ const f=fixture(); const read=deferred(); try { await flush(); await f.h.value.resumeSession('same'); await flush(); f.h.value.updateDraft('origin caption'); await flush(); const image=extractPastedImages({files:[new File(['origin bytes'],'image.png',{type:'image/png'})]}).files[0]; image.arrayBuffer=()=>read.promise; const calls=[]; f.a.prompt.submitImages=async(...args)=>calls.push(args); f.a.prompt.submit=async(...args)=>calls.push(args); const sending=f.h.value.sendMessage('origin caption',[image]).catch(e=>e); await flush(); f.a.sessions.resume=async()=>({session_id:'other-live',stored_session_id:'other',running:false}); await f.h.value.resumeSession('same',{reconnect:true}); await flush(); read.resolve(new TextEncoder().encode('origin bytes').buffer); await sending; await flush(); f.h.value.updateDraft('destination only'); await flush(); await f.h.value.sendMessage('destination only'); assert.deepEqual(calls,[['other-live','destination only']]); } finally { read.resolve(new ArrayBuffer(0)); f.close(); } });

test('automatic tip changes owner and marked branch stays with origin', async()=>{ for (const marked of [false,true]) { const f=fixture(); try { await flush(); await f.h.value.resumeSession('same'); await flush(); f.h.value.updateDraft('origin'); await flush(); const owner=f.h.value.attachmentOwner; f.a.sessions.getLatestDescendant=async()=>({session_id:'tip'}); f.a.sessions.get=async id=>({model_config:marked && id==='tip'?{_delegate_from:'same'}:{},message_count:0}); await f.h.value.resumeSession('same',{reconnect:true}); await flush(); assert.equal(f.h.value.state.storedSessionId,marked?'same':'tip'); assert.equal(f.h.value.attachmentOwner===owner,marked); assert.equal(f.h.value.draft,marked?'origin':''); } finally {f.close();} } });

test('pre-rejected screenshot stays with origin when reconnect follows a different tip', async()=>{ const f=fixture(); try { await flush(); await f.h.value.resumeSession('same'); await flush(); f.h.value.updateDraft('origin caption'); await flush(); const image=extractPastedImages({files:[new File(['origin bytes'],'image.png',{type:'image/png'})]}).files[0]; const e=Error('rejected'); e.code=4017; f.a.prompt.submitImages=async()=>{throw e}; const error=await f.h.value.sendMessage('origin caption',[image]).catch(error=>error); const staged=restoreSubmissionFiles(error,[image],[]).files; assert.equal(staged.length,1); await flush(); const owner=f.h.value.attachmentOwner; f.a.sessions.getLatestDescendant=async()=>({session_id:'tip'}); await f.h.value.resumeSession('same',{reconnect:true}); await flush(); assert.notEqual(f.h.value.attachmentOwner,owner); assert.equal(f.h.value.draft,''); const calls=[]; f.a.prompt.submit=async(...args)=>calls.push(args); f.h.value.updateDraft('destination only'); await flush(); await f.h.value.sendMessage('destination only',[]); assert.deepEqual(calls,[['tip','destination only']]); } finally {f.close();} });

test('late origin history cannot paint after a destination opens', async()=>{ const f=fixture(); const history=deferred(); try { await flush(); f.a.sessions.getMessages=async id=>id==='same'?history.promise:{messages:[{id:2,role:'user',content:'destination'}]}; const opening=f.h.value.resumeSession('same'); await flush(); const other=f.h.value.resumeSession('other'); await other; await flush(); history.resolve({messages:[{id:1,role:'user',content:'origin'}]}); await opening; await flush(); assert.equal(f.h.value.state.storedSessionId,'other'); assert.deepEqual(f.h.value.state.messages.map(row=>row.content),['destination']); } finally {history.resolve({messages:[]}); f.close();} });


test('hydration overflow triggers one bounded canonical refetch and marks evidence uncertain', async()=>{ const f=fixture(); const history=deferred(); try { await flush(); let fetches=0; f.a.sessions.getMessages=()=>{ fetches++; return fetches===1 ? history.promise : Promise.resolve({messages:[]}); }; const opening=f.h.value.resumeSession('same'); await flush(); for(let i=0;i<140;i++) emit(f.a,'message.interim',{text:`part ${i}`}); await flush(); history.resolve({messages:[]}); await opening; await flush(); assert.equal(fetches,2); assert.equal(f.h.value.state.hydrationUncertain,true); assert.ok(f.h.value.state.messages.some(m=>m.content.includes('part 139'))); } finally {history.resolve({messages:[]});f.close();} });

test('a socket lifecycle change invalidates a pending hydration even with the same live id', async()=>{ const f=fixture(); const history=deferred(); try { await flush(); f.a.sessions.getMessages=()=>history.promise; const opening=f.h.value.resumeSession('same'); await flush(); f.a.emitState('closed'); f.a.emitState('open'); await flush(); history.resolve({messages:[{id:1,role:'assistant',content:'stale snapshot'}]}); await opening; await flush(); assert.ok(!f.h.value.state.messages.some(m=>m.content==='stale snapshot')); } finally {history.resolve({messages:[]});f.close();} });


test('overflow refetch failure is bounded and keeps live terminal evidence', async()=>{ const f=fixture(); const first=deferred(); try { await flush(); let calls=0; f.a.sessions.getMessages=()=>++calls===1?first.promise:Promise.reject(Error('offline')); const opening=f.h.value.resumeSession('same'); await flush(); for(let i=0;i<130;i++) emit(f.a,'message.interim',{text:'x'}); emit(f.a,'message.complete',{text:'finished'}); await flush(); first.resolve({messages:[]}); await opening; await flush(); assert.equal(calls,2); assert.equal(f.h.value.state.running,false); assert.equal(f.h.value.state.hydrationUncertain,true); assert.equal(f.h.value.state.messages.filter(m=>m.content==='finished').length,1); } finally {first.resolve({messages:[]});f.close();} });


test('verified binding retains interim and tool events received before resume resolves', async()=>{ const f=fixture(); const resume=deferred(); try { await flush(); await f.h.value.resumeSession('same'); await flush(); f.a.sessions.resume=()=>resume.promise; const opening=f.h.value.resumeSession('same',{reconnect:true}); await flush(); emit(f.a,'message.interim',{text:'before binding'}); emit(f.a,'tool.start',{tool_id:'prebind',name:'lookup'}); await flush(); resume.resolve({session_id:'same',stored_session_id:'same',running:true}); await opening; await flush(); assert.ok(f.h.value.state.messages.some(m=>m.content==='before binding')); assert.ok(f.h.value.state.tools.some(t=>t.tool_id==='prebind')); } finally {resume.resolve({session_id:'same',stored_session_id:'same',running:true});f.close();} });


test('pre-bind overflow retains a terminal observation and performs at most one refetch', async()=>{ const f=fixture(); const resume=deferred(); try { await flush(); await f.h.value.resumeSession('same'); await flush(); f.a.sessions.resume=()=>resume.promise; let calls=0; f.a.sessions.getMessages=async()=>{calls++;return {messages:[]}}; const opening=f.h.value.resumeSession('same',{reconnect:true}); await flush(); for(let i=0;i<140;i++) emit(f.a,'message.interim',{text:'x'}); emit(f.a,'message.complete',{text:'finished'}); await flush(); resume.resolve({session_id:'same',stored_session_id:'same',running:true}); await opening; await flush(); assert.equal(calls,2); assert.equal(f.h.value.state.running,false); assert.equal(f.h.value.state.hydrationUncertain,true); assert.equal(f.h.value.state.messages.filter(m=>m.content==='finished').length,1); } finally {resume.resolve({session_id:'same',stored_session_id:'same',running:true});f.close();} });

test('supersession drops buffered pre-bind evidence from the previous owner', async()=>{ const f=fixture(); const resume=deferred(); try { await flush(); await f.h.value.resumeSession('same'); await flush(); f.a.sessions.resume=id=>id==='same'?resume.promise:Promise.resolve({session_id:id,stored_session_id:id,running:false}); const old=f.h.value.resumeSession('same',{reconnect:true}); await flush(); emit(f.a,'message.interim',{text:'origin only'}); await flush(); await f.h.value.resumeSession('other'); resume.resolve({session_id:'same',stored_session_id:'same',running:false}); await old; await flush(); assert.equal(f.h.value.state.storedSessionId,'other'); assert.ok(!f.h.value.state.messages.some(m=>m.content.includes('origin only'))); } finally {resume.resolve({session_id:'same',stored_session_id:'same',running:false});f.close();} });


test('empty saved history keeps earlier provisional activity in recovery', async()=>{ const f=fixture(); try { await flush(); await f.h.value.resumeSession('same'); await flush(); f.h.value.updateDraft('sent'); await flush(); const d=deferred(); f.a.prompt.submit=()=>d.promise; const sending=f.h.value.sendMessage('sent').catch(e=>e); await flush(); d.reject(Error('lost')); await sending; await flush(); await f.h.value.resumeSession('same',{reconnect:true}); await flush(); assert.equal(f.h.value.state.messages.filter(m=>m.recovery && m.content==='sent').length,1); } finally {f.close();} });

test('failed superseding resume detaches until a verified retry', async()=>{ const f=fixture(); const resume=deferred(); try { await flush(); await f.h.value.resumeSession('same'); await flush(); f.h.value.updateDraft('origin'); await flush(); const owner=f.h.value.attachmentOwner; f.a.sessions.resume=id=>id==='same'?resume.promise:Promise.reject(Error('refused')); const pending=f.h.value.resumeSession('same',{reconnect:true}); await flush(); await f.h.value.resumeSession('other').catch(()=>{}); await flush(); assert.equal(f.h.value.state.storedSessionId,null); assert.equal(f.h.value.draft,''); assert.notEqual(f.h.value.attachmentOwner,owner); assert.equal(f.h.value.unverifiedOwner,true); resume.resolve({session_id:'same',stored_session_id:'same'}); await pending; f.a.sessions.resume=async()=>({session_id:'same',stored_session_id:'same'}); await f.h.value.resumeSession('same'); await flush(); assert.equal(f.h.value.draft,'origin'); } finally {resume.resolve({});f.close();} });

test('socket close after resume RPC detaches until verified retry', async()=>{ const f=fixture(); const resume=deferred(); try { await flush(); await f.h.value.resumeSession('same'); await flush(); f.a.sessions.resume=()=>resume.promise; const pending=f.h.value.resumeSession('same',{reconnect:true}); await flush(); f.a.emitState('closed'); await flush(); resume.reject(Error('closed')); await pending.catch(()=>{}); await flush(); assert.equal(f.h.value.state.storedSessionId,null); assert.equal(f.h.value.unverifiedOwner,true); assert.equal(f.h.value.state.switching,false); f.a.emitState('open'); await flush(); f.a.sessions.resume=async()=>({session_id:'rotated',stored_session_id:'same'}); await f.h.value.resumeSession('same',{reconnect:true}); await flush(); assert.equal(f.h.value.state.liveSessionId,'rotated'); } finally {f.close();} });

test('first resume retains pre-bind error and overflow retains tool completion', async()=>{ for(const mode of ['error','tool']) { const f=fixture(); const resume=deferred(); try { await flush(); f.a.sessions.resume=()=>resume.promise; const pending=f.h.value.resumeSession('same'); await flush(); if(mode==='tool') { emit(f.a,'tool.start',{tool_id:'t',name:'lookup'}); for(let i=0;i<140;i++) emit(f.a,'message.interim',{text:'x'}); emit(f.a,'tool.complete',{tool_id:'t',name:'lookup'}); } else emit(f.a,'error',{message:'synthetic failure'}); resume.resolve({session_id:'same',stored_session_id:'same',running:true}); await pending; await flush(); if(mode==='error') { assert.equal(f.h.value.state.running,false); assert.match(f.h.value.state.error,/synthetic failure/); } else assert.equal(f.h.value.state.tools.find(t=>t.tool_id==='t')?.status,'complete'); } finally {resume.resolve({});f.close();} } });

test('running tool remains visible across verified live rotation', async()=>{ const {selectDisplayStatus}=await import('../lib/hermes/displayStatus.js'); const f=fixture(); try { await flush(); await f.h.value.resumeSession('same'); await flush(); emit(f.a,'tool.start',{tool_id:'t',name:'lookup'}); await flush(); f.a.sessions.resume=async()=>({session_id:'rotated',stored_session_id:'same',running:true}); await f.h.value.resumeSession('same',{reconnect:true}); await flush(); assert.equal(selectDisplayStatus(f.h.value.state).label,'Using tools'); } finally {f.close();} });

test('explicit new chat hands the editable draft to its created owner', async()=>{ const f=fixture(); try { await flush(); f.h.value.updateDraft('unsent'); await flush(); await f.h.value.createSession(); await flush(); assert.equal(f.h.value.draft,'unsent'); assert.equal(f.storage.get('workdash.hermes.chat.draft:same'),'unsent'); await f.h.value.resumeSession('other'); await f.h.value.resumeSession('same'); await flush(); assert.equal(f.h.value.draft,'unsent'); } finally {f.close();} });

test('missing live id with a changed stored id cannot route to the old live session', async()=>{ const f=fixture(); try { await flush(); await f.h.value.resumeSession('same'); await flush(); f.a.sessions.resume=async()=>({stored_session_id:'other',running:false}); await f.h.value.resumeSession('same',{reconnect:true}); await flush(); const calls=[]; f.a.prompt.submit=async(...args)=>calls.push(args); await f.h.value.sendMessage('destination').catch(()=>{}); assert.ok(!calls.some(([id])=>id==='same')); } finally {f.close();} });

test('delayed rename cannot change a later session title', async()=>{ const f=fixture(); const rename=deferred(); try { await flush(); await f.h.value.resumeSession('same'); await flush(); f.a.sessions.rename=()=>rename.promise; const pending=f.h.value.renameSession('same','old title'); await flush(); f.a.sessions.resume=async id=>({session_id:id,stored_session_id:id,info:{title:'destination'}}); await f.h.value.resumeSession('other'); await flush(); rename.resolve(); await pending; await flush(); assert.equal(f.h.value.state.storedSessionId,'other'); assert.equal(f.h.value.state.title,'destination'); } finally {rename.resolve();f.close();} });

test('socket close before a stale resume result detaches and releases switching', async()=>{ const f=fixture(); const resume=deferred(); try { await flush(); await f.h.value.resumeSession('same'); await flush(); f.a.sessions.resume=()=>resume.promise; const pending=f.h.value.resumeSession('same',{reconnect:true}); await flush(); f.a.emitState('closed'); await flush(); resume.resolve({session_id:'same',stored_session_id:'same'}); await pending; await flush(); assert.equal(f.h.value.state.storedSessionId,null); assert.equal(f.h.value.unverifiedOwner,true); assert.equal(f.h.value.state.switching,false); } finally {resume.resolve({});f.close();} });

test('pre-bind tool completion survives buffer overflow', async()=>{ const f=fixture(); const resume=deferred(); try { await flush(); f.a.sessions.resume=()=>resume.promise; const pending=f.h.value.resumeSession('same'); await flush(); emit(f.a,'tool.start',{tool_id:'t',name:'lookup'}); for(let i=0;i<140;i++) emit(f.a,'message.interim',{text:'x'}); emit(f.a,'tool.complete',{tool_id:'t',name:'lookup'}); resume.resolve({session_id:'same',stored_session_id:'same',running:true}); await pending; await flush(); assert.equal(f.h.value.state.tools.find(t=>t.tool_id==='t')?.status,'complete'); } finally {resume.resolve({});f.close();} });

test('failed switch detaches origin ownership and a fresh chat cannot submit its staged picker file', async()=>{ const f=fixture(); const reconnect=deferred(); try { await flush(); await f.h.value.resumeSession('same'); await flush(); const owner=f.h.value.attachmentOwner; const file=new File(['origin bytes'],'origin.png',{type:'image/png'}); f.a.sessions.resume=id=>id==='same'?reconnect.promise:Promise.reject(Error('refused')); const pending=f.h.value.resumeSession('same',{reconnect:true}); await flush(); await f.h.value.resumeSession('other').catch(()=>{}); await flush(); assert.equal(f.h.value.state.storedSessionId,null); assert.equal(f.h.value.attachmentIsCurrent(owner),false); assert.equal(f.h.value.unverifiedOwner,true); f.a.sessions.create=async()=>({session_id:'fresh',stored_session_id:'fresh'}); await f.h.value.createSession(); await flush(); assert.equal(f.h.value.attachmentIsCurrent(owner),false); const calls=[]; f.a.prompt.submit=async(...args)=>calls.push(args); f.a.prompt.submitImages=async(...args)=>calls.push(args); const eligible=f.h.value.attachmentIsCurrent(owner)?[file]:[]; await f.h.value.sendMessage('fresh only',eligible); assert.deepEqual(calls,[['fresh','fresh only']]); reconnect.resolve({session_id:'same',stored_session_id:'same'}); await pending; } finally {reconnect.resolve({});f.close();} });

test('changed resume followed by failed history stays detached through repeated retries', async()=>{ const f=fixture(); try { await flush(); await f.h.value.resumeSession('same'); await flush(); f.h.value.updateDraft('private A'); await flush(); f.a.sessions.resume=async()=>({session_id:'same',stored_session_id:'B'}); f.a.sessions.getMessages=async()=>{throw Error('offline')}; for(let i=0;i<2;i++){ await f.h.value.resumeSession('same',{reconnect:true}).catch(()=>{}); await flush(); assert.equal(f.h.value.unverifiedOwner,true); assert.equal(f.h.value.draft,''); const calls=[]; f.a.prompt.submit=async(...args)=>calls.push(args); await f.h.value.sendMessage('private A').catch(()=>{}); assert.deepEqual(calls,[]); } } finally {f.close();} });

test('unscoped interim cannot enter a destination before or after bind', async()=>{ const f=fixture(); const d=deferred(); try { await flush(); await f.h.value.resumeSession('same'); await flush(); f.a.sessions.resume=()=>d.promise; const opening=f.h.value.resumeSession('B'); await flush(); f.a.emit({type:'message.interim',payload:{text:'private unscoped'}}); d.resolve({session_id:'B',stored_session_id:'B'}); await opening; await flush(); f.a.emit({type:'message.interim',payload:{text:'private unscoped'}}); await flush(); assert.ok(!f.h.value.state.messages.some(m=>m.content.includes('private unscoped'))); } finally {d.resolve({});f.close();} });

test('hidden new draft is not inherited by explicit create from another session', async()=>{ const f=fixture(); try { await flush(); f.h.value.updateDraft('hidden'); await flush(); await f.h.value.resumeSession('A'); await flush(); f.a.sessions.create=async()=>({session_id:'C',stored_session_id:'C'}); await f.h.value.createSession(); await flush(); assert.equal(f.h.value.draft,''); } finally {f.close();} });

test('direct create then send consumes original new draft', async()=>{ const f=fixture(); try { await flush(); f.h.value.updateDraft('hidden'); await flush(); await f.h.value.createSession(); await flush(); await f.h.value.sendMessage('hidden'); await flush(); f.a.sessions.create=async()=>({session_id:'B',stored_session_id:'B'}); await f.h.value.createSession(); await flush(); assert.equal(f.h.value.draft,''); } finally {f.close();} });

test('auto-created image acknowledgement consumes origin after navigating away', async()=>{ const f=fixture(); const d=deferred(); try { await flush(); f.h.value.updateDraft('submitted'); await flush(); f.a.prompt.submitImages=()=>d.promise; const image=extractPastedImages({files:[new File(['bytes'],'x.png',{type:'image/png'})]}).files[0]; const sending=f.h.value.sendMessage('submitted',[image]).catch(e=>e); await flush(); await f.h.value.resumeSession('B'); await flush(); d.resolve(); await sending; await flush(); await f.h.value.resumeSession('same'); await flush(); assert.equal(f.h.value.draft,''); } finally {d.resolve();f.close();} });

test('pre-bind overflow preserves later active tool start', async()=>{ const f=fixture(); const d=deferred(); try { await flush(); f.a.sessions.resume=()=>d.promise; const opening=f.h.value.resumeSession('same'); await flush(); for(let i=0;i<128;i++) emit(f.a,'message.interim',{text:'x'}); emit(f.a,'tool.start',{tool_id:'late-tool',name:'lookup'}); d.resolve({session_id:'same',stored_session_id:'same',running:true}); await opening; await flush(); assert.ok(f.h.value.state.tools.some(t=>t.tool_id==='late-tool')); } finally {d.resolve({});f.close();} });

test('create requires explicit nonconflicting live and stored identities', async()=>{ for(const result of [{stored_session_id:'A'},{session_id:'live',stored_session_id:'A',info:{stored_session_id:'B'}},{session_id:'live'}]) { const f=fixture(); try { await flush(); f.a.sessions.create=async()=>result; await f.h.value.createSession().catch(()=>{}); await flush(); const calls=[]; f.a.prompt.submit=async(...args)=>calls.push(args); await f.h.value.sendMessage('unsafe').catch(()=>{}); assert.deepEqual(calls,[]); assert.equal(f.h.value.unverifiedOwner,true); } finally {f.close();} } });

test('close during descendant lookup releases switch and keeps retry target', async()=>{ const f=fixture(); const d=deferred(); try { await flush(); await f.h.value.resumeSession('same'); await flush(); f.a.sessions.getLatestDescendant=()=>d.promise; const opening=f.h.value.resumeSession('same',{reconnect:true}); await flush(); f.a.emitState('closed'); d.resolve(null); await opening; await flush(); assert.equal(f.h.value.state.switching,false); assert.equal(f.h.value.state.storedSessionId,'same'); } finally {d.resolve(null);f.close();} });

test('auto-created image acknowledgement after navigation preserves newer origin edit', async()=>{ const f=fixture(); const d=deferred(); try { await flush(); f.h.value.updateDraft('submitted'); await flush(); f.a.prompt.submitImages=()=>d.promise; const image=extractPastedImages({files:[new File(['bytes'],'x.png',{type:'image/png'})]}).files[0]; const sending=f.h.value.sendMessage('submitted',[image]).catch(e=>e); await flush(); f.h.value.updateDraft('newer edit'); await flush(); await f.h.value.resumeSession('B'); await flush(); d.resolve(); await sending; await flush(); await f.h.value.resumeSession('same'); await flush(); assert.equal(f.h.value.draft,'newer edit'); } finally {d.resolve();f.close();} });

test('failed create RPC detaches the prior binding and blocks submission', async()=>{ const f=fixture(); try { await flush(); await f.h.value.resumeSession('same'); await flush(); f.h.value.updateDraft('private'); await flush(); f.a.sessions.create=async()=>{throw Error('lost acknowledgement')}; await f.h.value.createSession().catch(()=>{}); await flush(); assert.equal(f.h.value.unverifiedOwner,true); assert.equal(f.h.value.draft,''); const calls=[]; f.a.prompt.submit=async(...args)=>calls.push(args); await f.h.value.sendMessage('private').catch(()=>{}); assert.deepEqual(calls,[]); } finally {f.close();} });

test('terminal before a flood of tool completions remains authoritative', async()=>{ const f=fixture(); const resume=deferred(); try { await flush(); f.a.sessions.resume=()=>resume.promise; const opening=f.h.value.resumeSession('same'); await flush(); emit(f.a,'message.complete',{text:'finished'}); for(let i=0;i<128;i++) emit(f.a,'tool.complete',{tool_id:`t${i}`}); resume.resolve({session_id:'same',stored_session_id:'same',running:true}); await opening; await flush(); assert.equal(f.h.value.state.running,false); assert.ok(f.h.value.state.messages.some(m=>m.content==='finished')); } finally {resume.resolve({session_id:'same',stored_session_id:'same'});f.close();} });

test('new approval survives delayed history and stale resume prompt', async()=>{ const f=fixture(); const history=deferred(); try { await flush(); f.a.sessions.resume=async()=>({session_id:'same',stored_session_id:'same',pending_approval:{request_id:'old'}}); f.a.sessions.getMessages=()=>history.promise; const opening=f.h.value.resumeSession('same'); await flush(); emit(f.a,'approval.request',{request_id:'new'}); await flush(); history.resolve({messages:[]}); await opening; await flush(); assert.equal(f.h.value.state.approval?.request_id,'new'); } finally {history.resolve({messages:[]}); f.close();} });

test('deleting the session during hydration releases switching', async()=>{const f=fixture(); const history=deferred(); try {await flush(); f.a.sessions.getMessages=()=>history.promise; const opening=f.h.value.resumeSession('same'); await flush(); await f.h.value.removeSession('same'); await flush(); history.resolve({messages:[]}); await opening; await flush(); assert.equal(f.h.value.sessionSwitching,false); f.h.value.updateDraft('editable'); await flush(); assert.equal(f.h.value.draft,'editable');} finally {history.resolve({messages:[]}); f.close();}});

test('successful deletion fences a pending session before it binds', async()=>{const f=fixture(); const deletion=deferred(); const resume=deferred(); try {await flush(); await f.h.value.resumeSession('A'); await flush(); f.a.sessions.delete=()=>deletion.promise; const removing=f.h.value.removeSession('B'); f.a.sessions.resume=()=>resume.promise; const opening=f.h.value.resumeSession('B'); await flush(); deletion.resolve(); await removing; await flush(); resume.resolve({session_id:'B',stored_session_id:'B'}); await opening; await flush(); assert.notEqual(f.h.value.state.storedSessionId,'B'); assert.equal(f.h.value.sessionSwitching,false);} finally {deletion.resolve(); resume.resolve({}); f.close();}});

test('failed switch does not restore its deleted origin', async()=>{const f=fixture(); const lookup=deferred(); try {await flush(); await f.h.value.resumeSession('same'); await flush(); f.a.sessions.getLatestDescendant=()=>lookup.promise; const opening=f.h.value.resumeSession('B').catch(()=>{}); await flush(); await f.h.value.removeSession('same'); lookup.reject(Error('offline')); await opening; await flush(); assert.notEqual(f.h.value.state.storedSessionId,'same'); assert.equal(f.h.value.sessionSwitching,false);} finally {lookup.resolve(null); f.close();}});

test('failed deletion preserves the active draft and attachment owner', async()=>{const f=fixture(); try {await flush(); await f.h.value.resumeSession('same'); await flush(); f.h.value.updateDraft('keep'); await flush(); const owner=f.h.value.attachmentOwner; f.a.sessions.delete=async()=>{throw Error('refused');}; await assert.rejects(f.h.value.removeSession('same'),/refused/); await flush(); assert.equal(f.h.value.state.storedSessionId,'same'); assert.equal(f.h.value.draft,'keep'); assert.equal(f.h.value.attachmentIsCurrent(owner),true);} finally {f.close();}});

test('unverified resume cannot seed a later created session from a hidden new draft', async()=>{const f=fixture(); try {await flush(); f.h.value.updateDraft('hidden'); await flush(); await f.h.value.resumeSession('same'); await flush(); f.a.sessions.resume=async()=>({session_id:'same'}); await f.h.value.resumeSession('same'); await flush(); f.a.sessions.create=async()=>({session_id:'C',stored_session_id:'C'}); await f.h.value.createSession(); await flush(); assert.equal(f.h.value.draft,'');} finally {f.close();}});

test('foreign REST identity cannot display or fall back to a foreign RPC projection', async()=>{const f=fixture(); try {await flush(); f.a.sessions.resume=async()=>({session_id:'B',stored_session_id:'B',messages:[{role:'user',content:'rpc foreign'}]}); f.a.sessions.getMessages=async()=>({session_id:'A',profile:'default',messages:[{id:1,role:'user',content:'REST foreign'}]}); await assert.rejects(()=>f.h.value.resumeSession('B'),/identity/i); await flush(); assert.ok(!f.h.value.state.messages.some(m=>/foreign/.test(m.content))); assert.equal(f.h.value.unverifiedOwner,true);} finally {f.close();}});

test('new server approval survives delayed REST and stale open request', async()=>{const f=fixture(); const history=deferred(); try {await flush(); f.a.sessions.resume=async()=>({session_id:'same',stored_session_id:'same',open_requests:[{id:'old',method:'approval',params:{session_id:'same'}}]}); f.a.sessions.getMessages=()=>history.promise; const opening=f.h.value.resumeSession('same'); await flush(); f.a.request({id:'new',method:'approval',params:{session_id:'same'}}); await flush(); history.resolve({messages:[]}); await opening; await flush(); assert.equal(f.h.value.state.approval?.srq_id,'new');} finally {history.resolve({messages:[]}); f.close();}});


test('overflow refetch rejects a changed default serving profile without displaying or caching it', async()=>{ const f=fixture(); const first=deferred(); try { await flush(); let calls=0; f.a.sessions.resume=async()=>({session_id:'A',stored_session_id:'B',running:false}); f.a.sessions.getMessages=()=>++calls===1?first.promise:Promise.resolve({session_id:'B',profile:'other',messages:[{id:2,role:'user',content:'foreign'}]}); const opening=f.h.value.resumeSession('A'); await flush(); for(let i=0;i<130;i++) emit(f.a,'message.interim',{text:'event'},'A'); first.resolve({session_id:'B',profile:'actual',messages:[]}); await assert.rejects(opening,/identity/i); await flush(); assert.equal(calls,2); assert.ok(!f.h.value.state.messages.some(m=>m.content==='foreign')); assert.ok(!writtenTranscripts.some(args=>JSON.stringify(args).includes('foreign'))); } finally {first.resolve({}); f.close();} });

test('acknowledgement after returning clears only the submitted draft during sidebar refresh', async()=>{ for(const action of ['sendMessage','queueMessage','steerMessage']) for(const edit of [false,true]) { const f=fixture(); const ack=deferred(); const sidebar=deferred(); try { await flush(); await f.h.value.resumeSession('A'); await flush(); if(action!=='sendMessage') { emit(f.a,'session.info',{running:true},'A'); await flush(); } f.h.value.updateDraft('sent'); await flush(); f.a.prompt.submit=()=>ack.promise; f.a.sessions.steer=()=>ack.promise; const context={files:0,processing:0,recording:false,liveVoiceActive:false,disabled:false,offline:false,pasteBlocked:false}; const sending=f.h.value[action]('sent',action==='sendMessage'?[]:context).catch(e=>e); await flush(); await f.h.value.resumeSession('B'); await flush(); f.a.refresh=()=>sidebar.promise; const opening=f.h.value.resumeSession('A'); await flush(); if(edit) { sidebar.resolve(); await opening; await flush(); f.h.value.updateDraft('sent'); await flush(); } ack.resolve({status:'queued'}); await sending; await flush(); assert.equal(f.h.value.draft,edit?'sent':'',`${action} edit=${edit}`); assert.equal(f.storage.get('workdash.hermes.chat.draft:A'),edit?'sent':undefined); } finally {sidebar.resolve(); ack.resolve(); f.close();} } });

test('auto-created acknowledged draft clears after returning while preserving equal newer edits', async()=>{ for(const image of [false,true]) for(const edit of [false,true]) { const f=fixture(); const ack=deferred(); try { await flush(); f.h.value.updateDraft('caption'); await flush(); f.a.prompt.submit=()=>ack.promise; f.a.prompt.submitImages=()=>ack.promise; const files=image?[extractPastedImages({files:[new File(['bytes'],'x.png',{type:'image/png'})]}).files[0]]:[]; const sending=f.h.value.sendMessage('caption',files).catch(e=>e); await flush(); await f.h.value.resumeSession('B'); await flush(); await f.h.value.resumeSession('same'); await flush(); assert.equal(f.h.value.draft,'caption'); if(edit) { f.h.value.updateDraft('caption'); await flush(); } ack.resolve(); await sending; await flush(); assert.equal(f.h.value.draft,edit?'caption':''); assert.equal(f.storage.get('workdash.hermes.chat.draft:same'),edit?'caption':undefined); } finally {ack.resolve();f.close();} } });

test('verified manual resume previews normalized cache while metadata runs and keeps composer locked', async()=>{
  const f=fixture(); const row=deferred(); const cache=deferred();
  try {
    await flush(); let metadataStarted=false;
    readCachedTranscript=()=>cache.promise;
    f.a.sessions.get=()=>{ metadataStarted=true; return row.promise; };
    const opening=f.h.value.resumeSession('same'); await flush();
    assert.equal(metadataStarted,true);
    assert.equal(f.h.value.transcriptPreview,null);
    cache.resolve({messages:[{id:1,role:'user',content:'question'},{id:2,role:'tool',tool_call_id:'tool-1',name:'lookup',content:'result'}]});
    await flush();
    const preview=f.h.value.transcriptPreview;
    assert.equal(preview.messages[0].content,'question');
    assert.equal(preview.tools[0].tool_id,'tool-1');
    assert.equal(preview.tools[0].turn_id,preview.messages[0].turn_id);
    assert.equal(f.h.value.sessionSwitching,true);
    assert.equal(f.h.value.state.messages.length,0);
    await assert.rejects(f.h.value.sendMessage('blocked'));
    row.resolve({message_count:0}); await opening; await flush();
    assert.equal(f.h.value.transcriptPreview,null);
    assert.equal(f.h.value.sessionSwitching,false);
  } finally {cache.resolve(null);row.resolve(null);f.close();}
});

test('events suppress and remove previews without losing live hydration evidence', async()=>{
  const f=fixture(); const row=deferred();
  try {
    await flush(); readCachedTranscript=async()=>({messages:[{id:1,role:'user',content:'cached'}]});
    f.a.sessions.get=()=>row.promise;
    const opening=f.h.value.resumeSession('same'); await flush();
    assert.ok(f.h.value.transcriptPreview);
    emit(f.a,'message.interim',{text:'live'}); await flush();
    assert.equal(f.h.value.transcriptPreview,null);
    row.resolve({message_count:0}); await opening; await flush();
    assert.ok(f.h.value.state.messages.some(m=>m.content==='live'));
  } finally {row.resolve(null);f.close();}
});

test('reconnect never displays a cached preview and sidebar refresh cannot delay completion', async()=>{
  const f=fixture(); const row=deferred(); const refresh=deferred();
  try {
    await flush(); await f.h.value.resumeSession('same'); await flush();
    readCachedTranscript=async()=>({messages:[{id:1,role:'user',content:'cached'}]});
    f.a.sessions.get=()=>row.promise; f.a.refresh=()=>refresh.promise;
    const opening=f.h.value.resumeSession('same',{reconnect:true}); await flush();
    assert.equal(f.h.value.transcriptPreview,null);
    row.resolve({message_count:0}); await opening; await flush();
    assert.equal(f.h.value.sessionSwitching,false);
  } finally {row.resolve(null);refresh.resolve();f.close();}
});

test('an event during a delayed cache read prevents a late preview', async()=>{
  const f=fixture(); const cache=deferred(); const row=deferred();
  try {
    await flush(); readCachedTranscript=()=>cache.promise; f.a.sessions.get=()=>row.promise;
    const opening=f.h.value.resumeSession('same'); await flush();
    emit(f.a,'message.interim',{text:'observed'}); await flush();
    cache.resolve({messages:[{id:1,role:'user',content:'stale'}]}); await flush();
    assert.equal(f.h.value.transcriptPreview,null);
    row.resolve({message_count:0}); await opening; await flush();
    assert.ok(f.h.value.state.messages.some(m=>m.content==='observed'));
  } finally {cache.resolve(null);row.resolve(null);f.close();}
});

test('an unverified resume cannot read or preview cached transcript', async()=>{
  const f=fixture();
  try {
    await flush(); let reads=0; readCachedTranscript=async()=>{reads++; return {messages:[{role:'user',content:'private'}]};};
    f.a.sessions.resume=async()=>({session_id:'same'});
    await f.h.value.resumeSession('same'); await flush();
    assert.equal(reads,0); assert.equal(f.h.value.transcriptPreview,null);
    assert.equal(f.h.value.unverifiedOwner,true);
  } finally {f.close();}
});

test('only accepted target activity suppresses a cached preview before and after binding', async()=>{
  for (const kind of ['foreign', 'unscoped', 'matching']) for (const phase of ['before', 'after']) {
    const f=fixture(); const resume=deferred(); const cache=deferred(); const row=deferred();
    try {
      await flush(); f.a.sessions.resume=()=>resume.promise; readCachedTranscript=()=>cache.promise; f.a.sessions.get=()=>row.promise;
      const opening=f.h.value.resumeSession('same'); await flush();
      const event=()=>f.a.emit({type:'message.interim',payload:{text:'activity'},...(kind==='unscoped'?{}:{session_id:kind==='matching'?'same':'other'})});
      if(phase==='before') event();
      resume.resolve({session_id:'same',stored_session_id:'same'}); await flush();
      if(phase==='after') event();
      cache.resolve({messages:[{id:1,role:'user',content:'cached'}]}); await flush();
      assert.equal(Boolean(f.h.value.transcriptPreview),kind!=='matching',`${kind} ${phase} delayed cache`);
      if(kind!=='matching') { event(); await flush(); assert.ok(f.h.value.transcriptPreview,`${kind} ${phase} visible preview`); }
      row.resolve({message_count:0}); await opening; await flush();
      if(kind==='matching') assert.ok(f.h.value.state.messages.some(m=>m.content==='activity'));
    } finally {resume.resolve({});cache.resolve(null);row.resolve(null);f.close();}
  }
});

test('pre-bind overflow suppresses preview even when owner evidence was displaced by foreign frames', async()=>{
  const f=fixture(); const resume=deferred(); const row=deferred();
  try {
    await flush(); f.a.sessions.resume=()=>resume.promise; f.a.sessions.get=()=>row.promise;
    readCachedTranscript=async()=>({messages:[{id:1,role:'user',content:'cached'}]});
    const opening=f.h.value.resumeSession('same'); await flush();
    emit(f.a,'message.interim',{text:'owner'},'same');
    for(let i=0;i<128;i++) emit(f.a,'message.complete',{text:'foreign'},'other');
    resume.resolve({session_id:'same',stored_session_id:'same'}); await flush();
    assert.equal(f.h.value.transcriptPreview,null);
    row.resolve({message_count:0}); await opening;
  } finally {resume.resolve({});row.resolve(null);f.close();}
});

test('pre-bind scoped prompts are replayed only for the verified live session', async()=>{
  for(const type of ['approval','clarify','sudo','secret']) for(const owner of ['previous','same']) {
    const f=fixture(); const resume=deferred();
    try {
      await flush(); await f.h.value.resumeSession('previous'); await flush();
      f.a.sessions.resume=()=>resume.promise;
      const opening=f.h.value.resumeSession('same'); await flush();
      emit(f.a,`${type}.request`,{request_id:'prompt',question:'question'},owner); await flush();
      assert.equal(Boolean(f.h.value.state[type]),false,`${type} ${owner} before bind`);
      resume.resolve({session_id:'same',stored_session_id:'same'}); await opening; await flush();
      assert.equal(Boolean(f.h.value.state[type]),owner==='same',`${type} ${owner}`);
    } finally {resume.resolve({});f.close();}
  }
});


test('cross-profile selection and new chat use the requested runtime', async () => {
  const f = fixture(); const calls = [];
  try {
    await flush();
    f.b.sessions.resume = async id => { calls.push(['resume', id]); return { session_id: id, stored_session_id: id }; };
    f.b.sessions.create = async () => { calls.push(['create']); return { session_id: 'new-b', stored_session_id: 'new-b' }; };
    f.h.value.selectProfile('b', 'chosen'); await flush();
    assert.equal(f.h.value.profile, 'b');
    assert.deepEqual(calls, [['resume', 'chosen']]);
    assert.equal(f.h.value.state.storedSessionId, 'chosen');
    f.h.value.selectProfile('', null, true); await flush();
    assert.equal(f.h.value.profile, '');
    f.h.value.selectProfile('b', null, true); await flush();
    assert.deepEqual(calls, [['resume', 'chosen'], ['create']]);
    assert.equal(f.h.value.state.storedSessionId, 'new-b');
  } finally { f.close(); }
});

test('latest rapid cross-profile selection wins before a render', async () => {
  const f = fixture(); const calls = [];
  try {
    await flush();
    f.a.sessions.resume = async id => { calls.push(['a', id]); return { session_id: id, stored_session_id: id }; };
    f.b.sessions.resume = async id => { calls.push(['b', id]); return { session_id: id, stored_session_id: id }; };
    f.h.value.selectProfile('b', 'old');
    f.h.value.selectProfile('', 'latest');
    await flush();
    assert.equal(f.h.value.profile, '');
    assert.deepEqual(calls, [['a', 'latest']]);
    assert.equal(f.h.value.state.storedSessionId, 'latest');
  } finally { f.close(); }
});


test('verified hot history stays isolated across profiles with the same session id', async () => {
  const f = fixture(); const row = deferred();
  try {
    await flush();
    f.b.history = [{ id: 1, role: 'user', content: 'B question' }, { id: 2, role: 'assistant', content: 'B answer' }];
    f.c.history = [{ id: 1, role: 'user', content: 'C question' }, { id: 2, role: 'assistant', content: 'C answer' }];
    f.h.value.selectProfile('b', 'same'); await flush();
    f.h.value.selectProfile('c', 'same'); await flush();
    f.b.sessions.get = () => row.promise;
    f.h.value.selectProfile('b', 'same'); await flush();
    assert.deepEqual(f.h.value.transcriptPreview?.messages.map(m => m.content), ['B question', 'B answer']);
    assert.equal(f.h.value.sessionSwitching, true);
    await assert.rejects(f.h.value.sendMessage('blocked'));
    row.resolve({ message_count: 2 }); await flush();
    assert.equal(f.h.value.transcriptPreview, null);
  } finally { row.resolve(null); f.close(); }
});


test('profile denial fences delayed default cache and requires fresh canonical retry', async () => {
  const f = fixture(); const cached = deferred(); const history = deferred();
  try {
    await flush(); readCachedTranscript = () => cached.promise;
    const opening = f.h.value.resumeSession('same'); await flush();
    denyProfileAuthorization(''); await flush();
    cached.resolve({ messages: [{ id: 1, role: 'assistant', content: 'denied cache' }] });
    await opening; await flush();
    assert.equal(f.h.value.transcriptPreview, null);
    assert.equal(f.h.value.unverifiedOwner, true);
    await assert.rejects(f.h.value.sendMessage('blocked'));
    f.a.sessions.getMessages = () => history.promise;
    const retry = f.h.value.resumeSession('same'); await flush();
    assert.equal(f.h.value.transcriptPreview, null);
    assert.equal(f.h.value.unverifiedOwner, true);
    history.resolve({ messages: [{ id: 2, role: 'assistant', content: 'fresh history' }] });
    await retry; await flush();
    assert.equal(f.h.value.unverifiedOwner, false);
    assert.deepEqual(f.h.value.state.messages.map(row => row.content), ['fresh history']);
  } finally { cached.resolve(null); history.resolve({ messages: [] }); f.close(); }
});

test('current history denial never falls back to disk or RPC history', async () => {
  const f = fixture();
  try {
    await flush();
    readCachedTranscript = async () => ({ messages: [{ id: 1, role: 'assistant', content: 'disk secret' }] });
    f.a.sessions.resume = async id => ({ session_id: id, stored_session_id: id, messages: [{ role: 'assistant', content: 'rpc secret' }] });
    f.a.sessions.getMessages = async () => { throw Error('403: denied'); };
    await f.h.value.resumeSession('same').catch(() => {}); await flush();
    assert.equal(f.h.value.unverifiedOwner, true);
    assert.equal(f.h.value.transcriptPreview, null);
    assert.doesNotMatch(JSON.stringify(f.h.value.state.messages), /disk secret|rpc secret/);
    await assert.rejects(f.h.value.sendMessage('blocked'));
  } finally { f.close(); }
});


test('ordinary completion refreshes owned hot history for a profile return', async () => {
  const f = fixture(); const held = deferred();
  try {
    await flush();
    await f.h.value.resumeSession('same'); await flush();
    await f.h.value.sendMessage('question'); await flush();
    const rows = [{ id: 1, role: 'user', content: 'question' }, { id: 2, role: 'assistant', content: 'answer' }];
    f.a.sessions.getMessages = async (_id, options = {}) => ({ messages: rows,
      pagination: { limit: options.limit, offset: options.offset, order: 'oldest', returned: rows.length } });
    emit(f.a, 'message.complete', { text: 'answer' }); await flush();
    assert.ok(writtenTranscripts.some(([, id, data]) => id === 'same' && data.messages.some(row => row.content === 'answer')));
    f.h.value.selectProfile('b', 'same'); await flush();
    f.a.sessions.resume = () => held.promise;
    f.h.value.selectProfile('', 'same'); await flush();
    assert.deepEqual(f.h.value.transcriptPreview?.messages.map(row => row.content), ['question', 'answer']);
  } finally { held.resolve({ session_id: 'same', stored_session_id: 'same' }); f.close(); }
});

test('ordinary completion cannot cache a delayed snapshot after denial or profile switch', async () => {
  for (const interruption of ['denial', 'switch']) {
    const f = fixture(); const held = deferred();
    try {
      await flush(); await f.h.value.resumeSession('same'); await flush();
      await f.h.value.sendMessage('question'); await flush();
      writtenTranscripts = [];
      f.a.sessions.getMessages = () => held.promise;
      emit(f.a, 'message.complete', { text: 'answer' }); await flush();
      if (interruption === 'denial') denyProfileAuthorization('');
      else f.h.value.selectProfile('b', 'same');
      await flush();
      held.resolve({ messages: [{ id: 1, role: 'assistant', content: 'stale' }], pagination: { limit: 500, offset: 0, order: 'oldest', returned: 1 } });
      await flush();
      assert.ok(!writtenTranscripts.some(([, , data]) => data.messages.some(row => row.content === 'stale')), interruption);
    } finally { held.resolve({ messages: [] }); f.close(); }
  }
});

test('mounted profile returns show bounded hot history before a delayed resume after two minutes', async () => {
  const f = fixture(); const held = deferred(); const named = deferred(); const deleted = deferred(); const now = Date.now;
  try {
    await flush();
    f.a.history = [{ id: 1, role: 'user', content: 'default question' }, { id: 2, role: 'assistant', content: 'default answer' }];
    f.b.history = [{ id: 1, role: 'user', content: 'named question' }, { id: 2, role: 'assistant', content: 'named answer' }];
    await f.h.value.resumeSession('same'); await flush();
    f.h.value.selectProfile('b', 'same'); await flush();
    Date.now = () => now() + 121000;
    f.a.sessions.resume = () => held.promise;
    f.a.sessions.getLatestMessages = async id => ({ session_id: id, profile: 'default', messages: [{ id: 3, role: 'assistant', content: 'new short answer' }] });
    f.h.value.selectProfile('', 'same'); await flush();
    assert.deepEqual(f.h.value.transcriptPreview?.messages.map(row => row.content), ['default question', 'default answer']);
    assert.equal(f.h.value.sessionSwitching, true);
    await assert.rejects(f.h.value.sendMessage('blocked'));
    held.resolve({ session_id: 'same', stored_session_id: 'same' }); await flush();
    assert.equal(f.h.value.transcriptPreview, null);
    f.b.sessions.resume = () => named.promise;
    f.h.value.selectProfile('b', 'same'); await flush();
    assert.deepEqual(f.h.value.transcriptPreview?.messages.map(row => row.content), ['named question', 'named answer']);
    named.resolve({ session_id: 'same', stored_session_id: 'same' }); await flush();
    f.h.value.invalidateProfileSession('', 'same');
    f.a.sessions.resume = () => deleted.promise;
    f.h.value.selectProfile('', 'same'); await flush();
    assert.equal(f.h.value.transcriptPreview, null);
  } finally { Date.now = now; held.resolve({ session_id: 'same', stored_session_id: 'same' }); named.resolve({ session_id: 'same', stored_session_id: 'same' }); deleted.resolve({ session_id: 'same', stored_session_id: 'same' }); f.close(); }
});

test('a named default roster and unchanged owned disk transcript warm the reconnect preview', async () => {
  const f = fixture(); const held = deferred();
  try {
    f.a.roster = [{ id: 'same', profile: 'default' }];
    await flush();
    const messages = [{ id: 1, role: 'user', content: 'disk question' }, { id: 2, role: 'assistant', content: 'disk answer' }];
    readCachedTranscript = async () => ({ messages, canonicalCount: 2, lastMessageId: 2 });
    syncDecision = 'skip';
    await f.h.value.resumeSession('same'); await flush();
    f.h.value.selectProfile('b'); await flush();
    f.a.sessions.resume = () => held.promise;
    f.h.value.selectProfile('', 'same'); await flush();
    assert.deepEqual(f.h.value.transcriptPreview?.messages.map(row => row.content), ['disk question', 'disk answer']);
  } finally { held.resolve({ session_id: 'same', stored_session_id: 'same' }); f.close(); }
});


for (const mode of ['create', 'switch']) test(`deleted origin cannot return after ${mode} connection failure`, async () => {
  {
    const f = fixture(); const connection = deferred();
    try {
      await flush(); await f.h.value.resumeSession('same'); await flush();
      f.a.ensureConnected = () => connection.promise;
      const first = mode === 'switch' ? f.h.value.resumeSession('B').catch(() => {}) : null;
      await flush();
      const pending = mode === 'switch' ? f.h.value.resumeSession('C').catch(() => {}) : f.h.value.createSession().catch(() => {});
      await flush(); await f.h.value.removeSession('same'); await flush();
      connection.reject(Error('offline')); await pending; if (first) await first; await flush();
      assert.notEqual(f.h.value.state.storedSessionId, 'same', mode);
      assert.equal(f.h.value.state.messages.length, 0, mode);
    } finally { connection.resolve(); f.close(); }
  }
});
