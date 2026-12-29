import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalRefreshEligible as eligible, createIdleCanonicalRefresh as create } from './idleCanonicalRefresh.js';
const page = (messages = [{id:1,role:'assistant',content:'ok'}]) => ({session_id:'stored',profile:'owner',messages,pagination:{limit:500,offset:0,order:'oldest',returned:messages.length}});
const deferred = () => { let resolve, reject; const promise = new Promise((a,b) => { resolve=a; reject=b; }); return {promise,resolve,reject}; };
const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture() {
 const calls=[], ready=[], deferreds=[];
 const runtime={sessions:{getMessages:(...args)=>{const d=deferred(); calls.push({args,...d}); return d.promise;}}};
 let view={runtime,profile:'owner',profileGen:1,sessionGen:2,liveSessionId:'live',storedSessionId:'stored',switching:false,blocked:false,state:{connectionState:'open',running:false,switching:false,activeTurnId:'A',messages:[],tools:[]}};
 let marker={runtime,profile:'owner',profileGen:1,sessionGen:2,liveId:'live',storedId:'stored'};
 const controller=create({getView:()=>view,getMarker:()=>marker,onReady:x=>ready.push(x),onDeferred:x=>deferreds.push(x)});
 return {calls,ready,deferreds,controller,get view(){return view;},set view(v){view=v;},get marker(){return marker;},set marker(v){marker=v;}};
}
test('coordinator API exists',()=>{assert.equal(typeof create,'function');assert.equal(typeof eligible,'function');});
test('eligibility short circuits and covers idle gates',()=>{
 const f=fixture(); assert.equal(eligible(f.view),true);
 for (const patch of [{blocked:true},{switching:true},{liveSessionId:null},{storedSessionId:null}]) assert.equal(eligible({...f.view,...patch}),false);
 for (const patch of [{connectionState:'closed'},{running:true},{switching:true},{pendingPrompt:{}},{approval:{}},{clarify:{}},{sudo:{}},{secret:{}},{messages:[{streaming:true}]},{tools:[{status:'running'}]}]) assert.equal(eligible({...f.view,state:{...f.view.state,...patch}}),false);
 assert.equal(eligible({...f.view,state:{...f.view.state,tools:[{status:'complete'},{status:'error'}]}}),true);
 const state={...f.view.state,running:true}; Object.defineProperty(state,'messages',{get(){throw Error('scanned');}}); assert.equal(eligible({...f.view,state}),false);
});
test('no marker, blocked and mismatched marker never fetch; null stored marker resolves only same owner',async()=>{
 const f=fixture(); const marker=f.marker; f.marker=null; f.controller.signal(); f.marker=marker; f.view={...f.view,blocked:true}; f.controller.signal(); f.view={...f.view,blocked:false}; f.marker={...marker,storedId:'other'}; f.controller.signal(); assert.equal(f.calls.length,0);
 f.marker={...marker,storedId:null}; f.controller.signal(); assert.equal(f.calls.length,1); f.calls[0].resolve(page()); await tick(); assert.equal(f.ready.length,1);
});
test('complete real REST emits action with captured metadata and unique token',async()=>{
 const f=fixture(); f.controller.signal(); assert.deepEqual(f.calls[0].args,['stored',{limit:500,offset:0,profile:'owner'}]); f.calls[0].resolve(page()); await tick();
 const r=f.ready[0]; assert.equal(r.marker,f.marker); assert.equal(r.expectedActiveTurnId,'A'); assert.equal(r.snapshot.status,'complete'); assert.equal(typeof r.token,'string'); assert.ok(r.token); assert.deepEqual(r.action,{type:'history.canonical',payload:{source:'rest',complete:true,messages:page().messages,liveSessionId:'live',storedSessionId:'stored',expectedActiveTurnId:'A',commitToken:r.token}});
 f.controller.signal(); f.calls[1].resolve(page()); await tick(); assert.notEqual(f.ready[1].token,r.token);
});
test('stale view, turn and marker invalidate delayed results',async()=>{
 for (const change of [f=>f.view={...f.view,runtime:{}},f=>f.view={...f.view,profile:'other'},f=>f.view={...f.view,profileGen:3},f=>f.view={...f.view,sessionGen:3},f=>f.view={...f.view,liveSessionId:'other'},f=>f.view={...f.view,storedSessionId:'other'},f=>f.view={...f.view,state:{...f.view.state,activeTurnId:'B'}},f=>f.marker={...f.marker}]) {
  const f=fixture(); f.controller.signal(); change(f); f.calls[0].resolve(page()); await tick(); assert.equal(f.ready.length,0); assert.equal(f.deferreds.length,0);
 }
});
test('new turn replaces old flight without old finally clearing it',async()=>{
 const f=fixture(); f.controller.signal(); f.view={...f.view,state:{...f.view.state,activeTurnId:'B'}}; f.controller.signal(); assert.equal(f.calls.length,2); f.calls[0].resolve(page()); await tick(); f.controller.signal(); assert.equal(f.calls.length,2); f.calls[1].resolve(page()); await tick(); assert.equal(f.ready.length,1); assert.equal(f.ready[0].expectedActiveTurnId,'B'); assert.equal(f.calls.length,3); f.calls[2].resolve(page()); await tick(); assert.equal(f.calls.length,3);
});
test('same flight coalesces external signals once without a loop',async()=>{
 const f=fixture(); f.controller.signal(); f.controller.signal(); f.controller.signal(); assert.equal(f.calls.length,1); f.calls[0].resolve(page()); await tick(); assert.equal(f.calls.length,2); f.calls[1].resolve(page()); await tick(); assert.equal(f.calls.length,2); assert.equal(f.ready.length,2);
});
test('error or incomplete defers without exposing rows or retrying',async()=>{
 for (const invalid of [false,true]) {const f=fixture(); f.controller.signal(); if(invalid) f.calls[0].resolve({...page(),session_id:'wrong'}); else f.calls[0].reject(Error('offline')); await tick(); assert.equal(f.ready.length,0); assert.equal(f.calls.length,1); assert.equal(f.deferreds.length,1); assert.ok(['error','incomplete'].includes(f.deferreds[0].status)); assert.equal('messages' in f.deferreds[0],false);}
});
test('canonical authorization failures report only a current owner', async () => {
 for (const status of [401, 403]) for (const stale of [false, true]) {
  const f = fixture(), denied = [];
  const controller = create({getView: () => f.view, getMarker: () => f.marker, onReady: () => {}, onAuthorizationFailure: profile => denied.push(profile)});
  controller.signal();
  if (stale) f.view = {...f.view, profile: 'other'};
  f.calls[0].reject(Error(`${status}: denied`));
  await tick();
  assert.deepEqual(denied, stale ? [] : ['owner']);
 }
});
test('dispose and StrictMode activation invalidate old flight',async()=>{
 const f=fixture(); f.controller.signal(); f.controller.dispose(); f.controller.signal(); assert.equal(f.calls.length,1); f.controller.activate(); f.controller.signal(); assert.equal(f.calls.length,2); f.calls[0].resolve(page()); await tick(); assert.equal(f.ready.length,0); f.calls[1].resolve(page()); await tick(); assert.equal(f.ready.length,1);
});

test('new owner replaces an old pending flight',async()=>{
 const f=fixture(); f.controller.signal(); const runtime={sessions:{getMessages:(...args)=>{const d=deferred(); f.calls.push({args,...d}); return d.promise;}}};
 f.view={...f.view,runtime,profileGen:4}; f.marker={...f.marker,runtime,profileGen:4}; f.controller.signal(); assert.equal(f.calls.length,2); f.calls[0].resolve(page()); await tick(); assert.equal(f.ready.length,0); f.calls[1].resolve(page()); await tick(); assert.equal(f.ready.length,1); assert.equal(f.ready[0].scope.runtime,runtime);
});
test('eight full pages hit bound without exposing partial rows',async()=>{
 const f=fixture(); f.controller.signal(); for(let i=0;i<8;i++){ assert.equal(f.calls.length,i+1); const rows=Array.from({length:500},(_,j)=>({id:i*500+j+1,role:'assistant',content:'x'})); f.calls[i].resolve({...page(rows),pagination:{limit:500,offset:i*500,order:'oldest',returned:500}}); await tick(); } assert.equal(f.calls.length,8); assert.equal(f.ready.length,0); assert.deepEqual(f.deferreds,[{status:'incomplete'}]);
});


test('actual reducer receipt gates canonical cache ownership', async () => {
 const { canonicalCommitMatches } = await import('./idleCanonicalRefresh.js');
 const { chatReducer, createInitialChatState } = await import('./chatReducer.js');
 const f=fixture(); f.controller.signal(); f.calls[0].resolve(page()); await tick();
 const pending=f.ready[0];
 let initial={...createInitialChatState(),liveSessionId:'live',storedSessionId:'stored',activeTurnId:'A',connectionState:'open'};
 const accepted=chatReducer(initial,pending.action);
 assert.notEqual(accepted,initial);
 const view={...f.view,state:accepted};
 assert.equal(canonicalCommitMatches(pending,accepted.canonicalRefreshReceipt,view,f.marker),true);
 const rejected=chatReducer({...initial,running:true},pending.action);
 assert.equal(canonicalCommitMatches(pending,rejected.canonicalRefreshReceipt,view,f.marker),false);
 for (const receipt of [{...accepted.canonicalRefreshReceipt,token:'wrong'},{...accepted.canonicalRefreshReceipt,expectedActiveTurnId:'B'},{...accepted.canonicalRefreshReceipt,storedSessionId:'other'}]) assert.equal(canonicalCommitMatches(pending,receipt,view,f.marker),false);
 assert.equal(canonicalCommitMatches(pending,accepted.canonicalRefreshReceipt,{...view,profile:'other'},f.marker),false);
 assert.equal(canonicalCommitMatches(pending,accepted.canonicalRefreshReceipt,view,{...f.marker}),false);
 assert.equal(canonicalCommitMatches(pending,accepted.canonicalRefreshReceipt,{...view,state:{...accepted,activeTurnId:'B'}},f.marker),false);
});

test('hook binds coordinator signals and actual receipt to captured cache', async () => {
 const {readFile} = await import('node:fs/promises');
 const source=await readFile(new URL('../../hooks/useHermesChat.js',import.meta.url),'utf8');
 assert.match(source,/createIdleCanonicalRefresh/);
 assert.match(source,/pendingCanonicalCommitRef\.current = metadata;\s*dispatch\(metadata\.action\)/);
 assert.match(source,/canonicalCommitMatches\(/);
 assert.match(source,/writeTranscript\(\s*cacheStore\(\),\s*pending\.scope\.storedSessionId/);
 assert.match(source,/profile: pending\.scope\.profile/);
 assert.match(source,/canonicalRefreshDriverRef\.current\.signal\(\)/);
 assert.match(source,/setCanonicalRefreshSignal/);
 assert.match(source,/connectionState === 'open'[\s\S]{0,250}setCanonicalRefreshSignal/);
 assert.match(source,/event\?\.type === 'message\.complete'[\s\S]{0,300}setCanonicalRefreshSignal/);
 assert.match(source,/runBusyInput\([\s\S]*?\.finally\(\(\) => \{[\s\S]{0,100}setCanonicalRefreshSignal/);
 assert.match(source,/\[canonicalRefreshSignal, canonicalEligible, runtime, profile, state\.liveSessionId,[\s\S]{0,100}state\.storedSessionId/);
 assert.match(source,/state\.canonicalRefreshReceipt/);
 assert.match(source,/messages: pending\.snapshot\.messages/);
 assert.match(source,/pendingCanonicalCommitRef\.current === pending/);
});

 test('validated snapshot keeps unproven observed answer and accepts later completion', async () => {
  const {chatReducer,createInitialChatState}=await import('./chatReducer.js');
  let s={...createInitialChatState(),connectionState:'open',liveSessionId:'live',storedSessionId:'stored'};
  s=chatReducer(s,{type:'history.loaded',payload:{messages:[{id:1,role:'user',content:'request'}]}});
  for(const event of [{type:'message.start',payload:{}},{type:'message.delta',payload:{text:'observed answer'}},{type:'message.complete',payload:{text:'observed answer',status:'complete'}}]) s=chatReducer(s,{type:'event',payload:{...event,session_id:'live'}});
  const before=s.messages; const action={type:'history.canonical',payload:{source:'rest',complete:true,messages:[{id:1,role:'user',content:'request'}],liveSessionId:'live',storedSessionId:'stored',expectedActiveTurnId:s.activeTurnId,commitToken:'owned'}};
  s=chatReducer(s,action); assert.ok(s.canonicalRefreshReceipt); assert.equal(s.canonicalRefreshReceipt.mode,'cache-only'); assert.deepEqual(s.messages,before); assert.notEqual(s.canonicalTerminalTurnId,s.activeTurnId);
  s=chatReducer(s,{type:'event',payload:{type:'message.complete',session_id:'live',payload:{text:'observed answer extended',status:'complete'}}});
  assert.equal(s.messages.filter(m=>m.role==='assistant').length,1); assert.equal(s.messages.at(-1).content,'observed answer extended');
 });

 test('sticky queue marker permits successive completed turns without a receipt loop', async () => {
  const f=fixture(); f.marker.trackLaterTurns=true;
  f.controller.signal(); f.calls[0].resolve(page()); await tick();
  assert.equal(f.ready.length,1); assert.equal(f.marker.trackLaterTurns,true);
  await tick(); assert.equal(f.calls.length,1);
  f.view={...f.view,state:{...f.view.state,activeTurnId:'B'}}; f.controller.signal();
  f.calls[1].resolve(page()); await tick(); assert.equal(f.ready.length,2); assert.equal(f.ready[1].expectedActiveTurnId,'B');
  f.view={...f.view,state:{...f.view.state,activeTurnId:'C'}}; f.controller.signal();
  f.calls[2].resolve(page()); await tick(); assert.equal(f.ready.length,3); assert.equal(f.ready[2].expectedActiveTurnId,'C');
 });
 test('hook preserves sticky marker after cache and caches only raw REST snapshot', async () => {
  const {readFile}=await import('node:fs/promises'); const source=await readFile(new URL('../../hooks/useHermesChat.js',import.meta.url),'utf8');
  assert.match(source,/if \(!pending\.marker\.trackLaterTurns\) busyCanonicalScopeRef\.current = null/);
  assert.match(source,/messages: pending\.snapshot\.messages/);
 });

 test('queued A then B and C completions cache owned raw snapshots', async () => {
  const {chatReducer,createInitialChatState}=await import('./chatReducer.js');
  const {canonicalCommitMatches}=await import('./idleCanonicalRefresh.js');
  const {runBusyInput}=await import('./busyInput.js');
  const {writeTranscript}=await import('../cache/hermesCache.js');
  const calls=[], cached=[];
  const runtime={prompt:{submit:async()=>({status:'queued'})},sessions:{getMessages:async()=>{calls.push(1); return page([{id:1,role:'user',content:'request'}]);}}};
  const scope={current:null};
  await runBusyInput({action:'queue',state:{running:true,connectionState:'open',liveSessionId:'live'},context:{files:0,processing:0,recording:false,liveVoiceActive:false,disabled:false,offline:false,pasteBlocked:false},text:'next',runtime,profile:'owner',profileGen:1,sessionGen:2,storedId:'stored',lock:{current:false},scope,owned:()=>true});
  let state={...createInitialChatState(),connectionState:'open',liveSessionId:'live',storedSessionId:'stored'};
  state=chatReducer(state,{type:'history.loaded',payload:{messages:[{id:1,role:'user',content:'request'}]}});
  const view=()=>({runtime,profile:'owner',profileGen:1,sessionGen:2,liveSessionId:'live',storedSessionId:'stored',switching:false,blocked:false,state});
  const store={putRecord:async record=>{if(record.kind==='transcript') cached.push(record);},getMeta:async()=>null,putMeta:async()=>{}};
  let pending; const driver=create({getView:view,getMarker:()=>scope.current,onReady:p=>{pending=p; state=chatReducer(state,p.action);}});
  for(const answer of ['A output','B output','C output']) {
   state=chatReducer(state,{type:'event',payload:{type:'message.start',session_id:'live',payload:{}}});
   state=chatReducer(state,{type:'event',payload:{type:'message.complete',session_id:'live',payload:{text:answer,status:'complete'}}});
   driver.signal(); await tick(); assert.equal(canonicalCommitMatches(pending,state.canonicalRefreshReceipt,view(),scope.current),true);
   await writeTranscript(store,'stored',{messages:pending.snapshot.messages},{profile:'owner'});
   assert.equal(scope.current.trackLaterTurns,true);
  }
  assert.equal(calls.length,3); assert.equal(cached.length,3);
  assert.ok(state.messages.some(m=>m.content==='C output'));
  for(const entry of cached) assert.deepEqual(entry.data.messages,[{id:1,role:'user',content:'request'}]);
 });
