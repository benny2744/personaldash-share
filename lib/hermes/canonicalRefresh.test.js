import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchCanonicalRestSnapshot, findCanonicalVoiceReply, voiceTurnOwnership } from './canonicalRefresh.js';

const rows = (start, count) => Array.from({length: count}, (_, i) => ({id:start+i, role:'assistant', content:`row ${start+i}`}));
const page = (messages, offset=0, overrides={}) => ({session_id:'s', profile:'owner', messages, pagination:{limit:500, offset, order:'oldest', returned:messages.length}, ...overrides});
const run = (fetchMessages, options={}) => fetchCanonicalRestSnapshot({storedSessionId:'s',profile:'owner',fetchMessages,isCurrent:()=>true,...options});
const failure = result => { assert.notEqual(result.status,'complete'); assert.equal(result.complete,false); assert.equal('messages' in result,false); };

test('short and empty pages prove completeness and preserve raw rows', async () => {
 for (const data of [rows(1,2), []]) {
  const calls=[]; const result=await run(async (...a)=>{calls.push(a);return page(data);});
  assert.equal(result.status,'complete'); assert.equal(result.complete,true); assert.deepEqual(result.messages,data); assert.equal(result.storedSessionId,'s'); assert.equal(result.profile,'owner');
  assert.deepEqual(calls,[['s',{limit:500,offset:0,profile:'owner'}]]);
 }
});
test('full pages use explicit offsets and need a short or empty end', async () => {
 for (const tail of [rows(501,3), []]) {
  const calls=[]; const result=await run(async (id, opts)=>{calls.push(opts);return page(opts.offset ? tail : rows(1,500),opts.offset);});
  assert.equal(result.status,'complete'); assert.deepEqual(result.messages,[...rows(1,500),...tail]); assert.deepEqual(calls.map(x=>x.offset),[0,500]);
 }
});
test('staleness before and after await prevents further requests', async () => {
 let calls=0; let current=false;
 let result=await run(async()=>{calls++;return page([]);},{isCurrent:()=>current}); assert.equal(result.status,'stale'); failure(result); assert.equal(calls,0);
 current=true; result=await run(async()=>{calls++;current=false;return page(rows(1,500));},{isCurrent:()=>current}); assert.equal(result.status,'stale'); failure(result); assert.equal(calls,1);
});
test('validates identities and strict row shape across pages', async () => {
 for (const bad of [0,-1,1.2,Number.MAX_SAFE_INTEGER+1,'1',null]) { const result=await run(async()=>page([{id:bad,role:'user',content:'x'}])); failure(result); }
 for (const invalid of [[{id:1,role:'user'}],[{id:1,role:2,content:'x'}],rows(1,501)]) failure(await run(async()=>page(invalid)));
 for (const next of [[{id:500,role:'user',content:'duplicate'}],[{id:499,role:'user',content:'backward'}]]) failure(await run(async(id,o)=>page(o.offset ? next : rows(1,500),o.offset)));
});
test('rejects malformed pagination, owner and session drift', async () => {
 for (const bad of [{limit:501,offset:0,order:'oldest',returned:0},{limit:500,offset:1,order:'oldest',returned:0},{limit:500,offset:0,order:'newest',returned:0},{limit:500,offset:0,order:'oldest',returned:1},null]) failure(await run(async()=>page([],0,{pagination:bad})));
 for (const overrides of [{session_id:'alias'},{profile:'other'},{profile:''},{messages:null}]) failure(await run(async()=>page([],0,overrides)));
 failure(await run(async(id,o)=>page(o.offset ? [] : rows(1,500),o.offset,{profile:o.offset ? 'other' : 'owner'}),{profile:''}));
 const learned=await run(async(id,o)=>page(o.offset ? [] : rows(1,500),o.offset),{profile:''}); assert.equal(learned.status,'complete'); assert.equal(learned.profile,'owner');
 failure(await run(async(id,o)=>page(o.offset ? [] : rows(1,500),o.offset,{session_id:o.offset?'alias':'s'})));
});
test('bounded limits never present truncated data as complete', async () => {
 let calls=0; const full=async(id,o)=>{calls++;return page(rows(o.offset+1,500),o.offset);};
 failure(await run(full,{maxPages:1})); assert.equal(calls,1);
 calls=0; failure(await run(full,{maxRows:500})); assert.equal(calls,1);
 for (const options of [{maxPages:0},{maxPages:Infinity},{maxRows:0},{maxRows:Infinity},{limit:501}]) { calls=0; failure(await run(full,options)); assert.equal(calls,0); }
});
test('fetch errors and stale rejection never expose rows or retry', async () => {
 let calls=0; let result=await run(async()=>{calls++;throw Error('offline');}); assert.equal(result.status,'error'); failure(result); assert.equal(calls,1);
 let current=true; result=await run(async()=>{current=false;throw Error('offline');},{isCurrent:()=>current}); assert.equal(result.status,'stale'); failure(result);
});


test('delayed cache scope is bound to owner, generations and session', async () => {
 const {canonicalScopeMatches} = await import('./canonicalRefresh.js');
 const runtime={}; const owner={runtime,profile:'alpha',profileGen:1,sessionGen:2,liveSessionId:'live',storedSessionId:'stored'};
 const view={...owner,switching:false};
 assert.equal(canonicalScopeMatches(owner,view),true);
 for (const patch of [{profile:'beta'},{runtime:{}},{profileGen:2},{sessionGen:3},{liveSessionId:'other'},{storedSessionId:'other'},{switching:true}]) assert.equal(canonicalScopeMatches(owner,{...view,...patch}),false);
 for (const patch of [{liveSessionId:null},{storedSessionId:null}]) assert.equal(canonicalScopeMatches({...owner,...patch},{...view,...patch}),false);
});

test('late completion timer preserves fresh canonical cache against partial and blocked views', async () => {
 const {flushCompletedTranscript} = await import('./transcriptSync.js');
 const {chatReducer,createInitialChatState} = await import('./chatReducer.js');
 const {createIdleCanonicalRefresh} = await import('./idleCanonicalRefresh.js');
 const {writeTranscript} = await import('../cache/hermesCache.js');
 const runtime={}; const scope={runtime,profile:'owner',profileGen:1,sessionGen:2,liveSessionId:'live',storedSessionId:'stored'};
 const rows=[{id:1,role:'user',content:'request'},{id:2,role:'assistant',content:'answer'}];
 let state={...createInitialChatState(),connectionState:'open',liveSessionId:'live',storedSessionId:'stored'};
 state=chatReducer(state,{type:'history.loaded',payload:{messages:[rows[0]]}});
 for(const event of [{type:'message.start',payload:{}},{type:'message.delta',payload:{text:'answer'}},{type:'message.complete',payload:{text:'answer',status:'complete'}}]) state=chatReducer(state,{type:'event',payload:{...event,session_id:'live'}});
 const marker={runtime,profile:'owner',profileGen:1,sessionGen:2,liveId:'live',storedId:'stored',trackLaterTurns:true};
 let pending; const view=()=>({...scope,blocked:false,switching:false,state});
 const driver=createIdleCanonicalRefresh({getView:view,getMarker:()=>marker,onReady:p=>{pending=p;state=chatReducer(state,p.action);}});
 runtime.sessions={getMessages:async()=>({session_id:'stored',profile:'owner',messages:rows,pagination:{limit:500,offset:0,order:'oldest',returned:2}})};
 driver.signal();await new Promise(resolve=>setImmediate(resolve));
 assert.equal(state.canonicalRefreshReceipt.mode,'cache-only');
 let cached; const store={putRecord:async record=>{if(record.kind==='transcript')cached=record;},getMeta:async()=>null,putMeta:async()=>{}};
 await writeTranscript(store,'stored',{messages:pending.snapshot.messages},{profile:'owner'});
 const tick = (current, patch = {}) =>
   flushCompletedTranscript(scope, { ...view(), state: current, ...patch }, () => store);
 const original = cached;
 const canonical = { ...state, messages: rows, tools: [], canonicalRefreshReceipt: {mode:'adopted'}, running:false };
 for (const current of [state, {...state, running:true}, {...state, canonicalRefreshReceipt:null},
   {...state, messages:[rows[0]], canonicalRefreshReceipt:{mode:'cache-only'}}]) {
   await tick(current);
   assert.equal(cached, original);
 }
 for (const patch of [{switching:true}, {blocked:true}, {profile:'other'}, {runtime:{}},
   {profileGen:2}, {sessionGen:3}, {liveSessionId:'other'}, {storedSessionId:'other'}]) {
   await tick(canonical, patch);
   assert.equal(cached, original);
 }
 for (const patch of [{pendingPrompt:{}}, {approval:{}}, {clarify:{}}, {sudo:{}}, {secret:{}},
   {running:true}, {switching:true}, {messages:[{...rows[0], streaming:true}]},
   {messages:[{...rows[0], id:0}]}, {messages:[{...rows[0], provisional:true}]}]) {
   await tick({...canonical, ...patch});
   assert.equal(cached, original);
 }
 await tick({...canonical, messages:[rows[0]], title:'Saved chat'});
 assert.equal(cached.id, 'transcript:named:owner:stored');
 assert.equal(cached.data.title, 'Saved chat');
 assert.deepEqual(cached.data.messages.map(row => row.id), [1]);
});

test('requires the exact new user prompt and a later canonical assistant reply', () => {
  const old = { id: 3, role: 'assistant', content: 'Old answer' };
  const request = { id: 4, role: 'user', content: 'What is the color?' };
  const reply = { id: 5, role: 'assistant', content: 'Saffron' };
  assert.equal(findCanonicalVoiceReply([old], 3, request.content), null);
  assert.equal(findCanonicalVoiceReply([old, request], 3, request.content), null);
  assert.equal(findCanonicalVoiceReply([old, request, reply], 3, request.content), reply);
  assert.equal(findCanonicalVoiceReply([old, request, reply], 3, 'A different prompt'), null);
  assert.equal(findCanonicalVoiceReply([old, request, reply, { id: 6, role: 'user', content: 'Another turn' }], 3, request.content), null);
  assert.equal(findCanonicalVoiceReply([old, request, { ...reply, tool_calls: [{ id: 'tool' }] }], 3, request.content), null);
});

test('voice ownership survives turn-ID changes and rejects a newer user prompt', () => {
 const messages = [{id:'voice-1',role:'user',turn_id:'old'}, {id:'a',role:'assistant',turn_id:'new'}];
 assert.equal(voiceTurnOwnership([], 'voice-1'),'missing');
 assert.equal(voiceTurnOwnership(messages, 'voice-1'),'current');
 assert.equal(voiceTurnOwnership([...messages,{id:'next',role:'user'}], 'voice-1'),'superseded');
 assert.equal(voiceTurnOwnership(messages, 'different-session'),'missing');
});
