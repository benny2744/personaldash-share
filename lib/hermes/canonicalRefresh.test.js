import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchCanonicalRestSnapshot, findCanonicalVoiceReply } from './canonicalRefresh.js';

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
