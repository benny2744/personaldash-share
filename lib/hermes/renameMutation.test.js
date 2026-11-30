import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { renameSession, clearHermesBootstrapCache } from './api.js';
const original = globalThis.fetch;
afterEach(() => { globalThis.fetch = original; clearHermesBootstrapCache(); });
const reply = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });
test('rename prepares an authenticated profile-scoped revision and applies it', async () => {
 const calls = [];
 globalThis.fetch = async (url, init = {}) => {
  calls.push([url, init]);
  if (url === '/api/hermes/bootstrap') return reply({basePath:'/hermes',token:'test'});
  if (url.includes('/mutation-snapshot')) return reply({session_id:'s/1',exists:true,runtime_revision:7,runtime_generation:3});
  const body = JSON.parse(init.body);
  if (!body.request_id || body.expected_revision !== 7 || body.expected_generation !== 3) return reply({detail:'client_upgrade_required'},409);
  return reply({ok:true});
 };
 assert.deepEqual(await renameSession('s/1', {title:'New'}, {profile:'coding'}), {ok:true});
 assert.equal(calls.length,3);
 assert.equal(calls[1][0],'/hermes/api/sessions/s%2F1/mutation-snapshot?profile=coding');
 assert.equal(calls[2][0],'/hermes/api/sessions/s%2F1?profile=coding');
 assert.equal(calls[1][1].headers.get('X-Hermes-Session-Token'),calls[2][1].headers.get('X-Hermes-Session-Token'));
});


test('missing and malformed snapshots fail before PATCH', async () => {
 for (const snapshot of [{session_id:'missing',exists:false,runtime_revision:0,runtime_generation:null}, {session_id:'missing',exists:true,runtime_revision:'3',runtime_generation:1}]) {
  let writes = 0;
  globalThis.fetch = async (url, init = {}) => {
   if (url === '/api/hermes/bootstrap') return reply({basePath:'/hermes',token:'test'});
   if (init.method === 'PATCH') { writes++; return reply({ok:true}); }
   return reply(snapshot);
  };
  await assert.rejects(renameSession('missing', {title:'x'}), /snapshot unavailable/);
  assert.equal(writes, 0);
 }
});

test('ambiguous write reuses identity; profiles keep separate identities', async () => {
 const requests = [];
 let snapshotCount = 0;
 let fail = true;
 globalThis.fetch = async (url, init = {}) => {
  if (url === '/api/hermes/bootstrap') return reply({basePath:'/hermes',token:'test'});
  if (url.includes('mutation-snapshot')) { snapshotCount++; return reply({session_id:'ambiguous',exists:true,runtime_revision:8,runtime_generation:4}); }
  requests.push([url,JSON.parse(init.body)]);
  if (fail) throw new TypeError('network lost');
  return reply({ok:true});
 };
 await assert.rejects(renameSession('ambiguous', {title:'x'}, {profile:'a'}), /network lost/);
 await assert.rejects(renameSession('ambiguous', {title:'x'}, {profile:'b'}), /network lost/);
 fail = false;
 await renameSession('ambiguous', {title:'x'}, {profile:'a'});
 assert.equal(snapshotCount,2);
 assert.equal(requests[0][1].request_id,requests[2][1].request_id);
 assert.notEqual(requests[0][1].request_id,requests[1][1].request_id);
 assert.equal(requests[0][1].expected_revision,requests[2][1].expected_revision);
});

test('conflict is surfaced with no automatic retry and later action prepares afresh', async () => {
 let reads=0, writes=0;
 globalThis.fetch = async (url, init = {}) => {
  if (url === '/api/hermes/bootstrap') return reply({basePath:'/hermes',token:'test'});
  if (url.includes('mutation-snapshot')) { reads++; return reply({session_id:'conflict',exists:true,runtime_revision:reads,runtime_generation:1}); }
  writes++; return writes === 1 ? reply({detail:'revision_conflict'},409) : reply({ok:true});
 };
 await assert.rejects(renameSession('conflict', {title:'x'}), /revision_conflict/);
 assert.equal(reads,1); assert.equal(writes,1);
 await renameSession('conflict', {title:'x'});
 assert.equal(reads,2); assert.equal(writes,2);
});
