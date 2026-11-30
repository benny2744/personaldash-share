import test from 'node:test';
import assert from 'node:assert/strict';
import { chatReducer, createInitialChatState } from './chatReducer.js';
import { fenceTaskStatus, projectTaskStatus, sessionTaskStatus } from './taskStatusProjection.js';
import { selectDisplayStatus } from './displayStatus.js';

const oldId='a'.repeat(32), newId='b'.repeat(32);
const event=(type,payload={})=>({type:'event',payload:{type,session_id:'live',payload}});
function fixture(rootId=oldId, aliases=[]) {
  const now=Date.now();
  return projectTaskStatus({collector_heartbeat:new Date(now).toISOString(),producer_health:'alive',coverage:true,
    applied_cursor:4,aliases,certificate:{version:1,scope:'local-legacy-tui',observed_at:now/1000,expires_at:now/1000+30,
      sessions:[{session_id:'s',root_id:rootId,closed:true,first_revision:1,through_revision:4}]}},
    [{kind:'turn',task_id:rootId,session_id:'s',state:'complete',revision:4}],now);
}
const initial=()=>({...createInitialChatState(),connectionState:'open',liveSessionId:'live',storedSessionId:'s'});
const visible=(snapshot,state,profile='',owner='s')=>sessionTaskStatus(fenceTaskStatus(snapshot,state.taskStatusFences,profile),owner);

test('new local turn fences old green until exact producer root, not merely another fetch',()=>{
  const old=fixture();let state=initial();
  assert.equal(visible(old,state).tone,'complete');
  state=chatReducer(state,{type:'user.message',payload:{text:'hello'}});
  assert.notEqual(visible(old,state).tone,'complete');
  state=chatReducer(state,event('message.start',{task_status_run_id:newId}));
  state=chatReducer(state,event('message.complete',{status:'complete'}));
  assert.match(visible(old,state).label,/Synchronizing/);
  assert.notEqual(visible({...old,syncedAt:new Date().toISOString()},state).tone,'complete');
  assert.equal(visible(fixture(newId),state).tone,'complete');
  assert.equal(old.certificate.sessions[0].root_id,oldId);
});

test('failure and interruption remain visible in tracked rows across session/profile navigation',()=>{
  const snapshot=fixture();
  for(const terminal of ['error','interrupted']) {
    let state=chatReducer(initial(),{type:'user.message',payload:{text:'new'}});
    state=chatReducer(state,event('message.start',{task_status_run_id:newId}));
    state=chatReducer(state,terminal==='error'?event('error',{message:'failed'}):{type:'mark.interrupted'});
    const expected=terminal==='error'?'Failed':'Interrupted';
    assert.equal(visible(snapshot,state).label,expected);
    state=chatReducer(state,{type:'session.switching'});
    assert.equal(visible(snapshot,state).label,expected);
    state=chatReducer(state,{type:'reset.session',payload:{profile:'other'}});
    assert.equal(visible(snapshot,state,'other').tone,'complete');
    state=chatReducer(state,{type:'reset.session',payload:{profile:''}});
    assert.equal(visible(snapshot,state).label,expected);
  }
});

test('compression shares fences while forks, other partitions and passive offline reads do not',()=>{
  const snapshot=fixture(oldId,[{from:'s',to:'tip'}]);
  let state=chatReducer(initial(),{type:'user.message',payload:{text:'new'}});
  const fenced=fenceTaskStatus(snapshot,state.taskStatusFences,'');
  assert.notEqual(sessionTaskStatus(fenced,'tip').tone,'complete');
  assert.equal(sessionTaskStatus(fenced,'fork'),null);
  assert.equal(visible(snapshot,state,'other','tip').tone,'complete');
  assert.equal(visible(snapshot,initial(),'','tip').tone,'complete');
  // A different transport's event must not alter the accepted local fence.
  state=chatReducer(state,{type:'event',payload:{type:'message.start',session_id:'foreign',payload:{task_status_run_id:oldId}}});
  assert.notEqual(visible(snapshot,state,'','tip').tone,'complete');
});

test('reopening a finished chat does not keep a Working fence', () => {
  let state = initial();
  state = chatReducer(state, { type: 'user.message', payload: { text: 'hello' } });
  state = chatReducer(state, { type: 'session.switching', payload: { previousLiveSessionId: 'live' } });
  state = chatReducer(state, { type: 'session.bound', payload: { liveSessionId: 'live', storedSessionId: 's', running: false } });
  state = chatReducer(state, { type: 'history.loaded', payload: { messages: [{ role: 'user', content: 'hello', id: 1 }, { role: 'assistant', content: 'done', id: 2 }], preserveActivity: true, storedSessionId: 's' } });
  assert.equal(state.running, false);
  assert.doesNotMatch(visible(fixture(), state).label, /Working/);
});

test('input waits outrank local working and disconnect stops asserting live local work',()=>{
  const snapshot=fixture();
  let state=chatReducer(initial(),{type:'user.message',payload:{text:'new'}});
  const waiting={...snapshot,tasks:[...snapshot.tasks,{kind:'input_approval',task_id:'input',session_id:'s',state:'queued',revision:5}]};
  assert.match(visible(waiting,state).label,/Approval needed/);
  assert.deepEqual(selectDisplayStatus(state,visible(waiting,state)),visible(waiting,state));
  assert.deepEqual(selectDisplayStatus({...state,runStatus:{kind:'compacting'}},visible(waiting,state)),visible(waiting,state));
  const uncertain=selectDisplayStatus({...state,connectionState:'closed'},visible(waiting,state));
  assert.equal(uncertain.tone,'neutral');
  assert.match(uncertain.label,/Connection uncertain.*approval needed/);
  state=chatReducer(state,{type:'connection',payload:'closed'});
  assert.notEqual(visible(snapshot,state).tone,'working');
  assert.notEqual(visible(snapshot,state).tone,'complete');
});
