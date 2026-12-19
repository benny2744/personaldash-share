import test from 'node:test';
import assert from 'node:assert/strict';
import { displaySessionId, projectTaskStatus, sessionTaskStatus } from './taskStatusProjection.js';
import { selectDisplayStatus } from './displayStatus.js';
import { getTaskStatusPartitions } from './taskStatusConfig.js';
test('new local failure or interruption outranks a persisted completed status', () => {
  const green = {tone:'complete', label:'All local tracked work finished'};
  assert.equal(selectDisplayStatus({connectionState:'open', lastTurnOutcome:'failed'}, green).label, 'Failed');
  assert.equal(selectDisplayStatus({connectionState:'open', interrupted:true}, green).label, 'Interrupted');
});

test('persisted background work survives disconnected gateway without claiming full coverage', () => {
  const snapshot = projectTaskStatus({source_id:'test',profile:'synthetic',collector_heartbeat:new Date().toISOString()}, [{session_id:'s',state:'running'}]);
  assert.equal(snapshot.coverage, false);
  const persistent = sessionTaskStatus(snapshot, 's');
  assert.equal(persistent.label, 'Background work · 1 active');
  assert.equal(persistent.fresh, false);
  assert.match(persistent.detail, /incomplete coverage/);
  const shown = selectDisplayStatus({ connectionState: 'closed' }, persistent);
  assert.match(shown.label, /Connection uncertain.*background work/);
  assert.match(selectDisplayStatus({ approval: true, connectionState: 'open' }, persistent).label, /Approval/);
  assert.equal(sessionTaskStatus(snapshot, 'other'), null);
  assert.equal(projectTaskStatus(null, []).status, 'unconfigured');
  assert.equal(projectTaskStatus({collector_heartbeat:'2000-01-01'}, []).status, 'stale');
});

test('compression aliases follow only the selected partition without changing origin', () => {
  const tasks = [{kind:'terminal', session_id:'old',state:'running'}, {kind:'terminal',session_id:'old',state:'complete'}];
  const one = projectTaskStatus({source_id:'s',profile:'one',epoch:'e',aliases:[{from:'old',to:'tip'}]}, tasks);
  const two = projectTaskStatus({source_id:'s',profile:'two',epoch:'e',aliases:[]}, tasks);
  assert.equal(displaySessionId(one, 'old'), 'tip');
  assert.match(sessionTaskStatus(one, 'tip').label, /1 active/);
  assert.equal(sessionTaskStatus(one, 'fork'), null);
  assert.equal(sessionTaskStatus(two, 'tip'), null);
  assert.equal(tasks[0].session_id, 'old');
  assert.equal(sessionTaskStatus({...one,tasks:[{...tasks[1],historical:true}]}, 'tip'), null);
});

test('collector liveness does not imply producer health or complete coverage', () => {
  const source = { collector_heartbeat: new Date().toISOString(), producer_health: 'unknown' };
  assert.equal(projectTaskStatus(source, []).status, 'uncertain');
  assert.equal(projectTaskStatus({ ...source, producer_health: 'alive' }, []).status, 'fresh');
  assert.equal(projectTaskStatus({ ...source, coverage: true }, []).coverage, false);
});

test('persisted terminal and pending-result evidence remains useful after reload', () => {
  const snapshot = { status: 'fresh', tasks: [{ kind: 'delegation', session_id: 's', state: 'complete', delivery: 'pending' }] };
  assert.match(sessionTaskStatus(snapshot, 's').label, /awaiting delivery/);
  snapshot.tasks[0].delivery = 'delivered';
  const done = sessionTaskStatus(snapshot, 's');
  assert.match(done.label, /Tracked executions finished/);
  assert.notEqual(done.tone, 'complete');
  snapshot.tasks.push({ kind: 'terminal', session_id: 's', state: 'running' });
  assert.match(sessionTaskStatus(snapshot, 's').label, /1 active/);
  snapshot.tasks.push({ kind: 'turn', session_id: 's', state: 'running' });
  assert.match(sessionTaskStatus(snapshot, 's').label, /Working/);
});

test('configured profile partitions fail closed and expose public identity only', () => {
  const partitions = [{ source: 'a', profile: 'default', uiProfile: '', password: 'synthetic-test-password' },
    { source: 'b', profile: 'named', uiProfile: 'named' }];
  assert.deepEqual(getTaskStatusPartitions({ HERMES_STATUS_PARTITIONS: JSON.stringify(partitions) }),
    partitions.map(({ source, profile, uiProfile }) => ({ source, profile, uiProfile })));
  assert.deepEqual(getTaskStatusPartitions({ HERMES_STATUS_PARTITIONS: '{bad' }), []);
  assert.deepEqual(getTaskStatusPartitions({ HERMES_STATUS_PARTITIONS: JSON.stringify([partitions[0], partitions[0]]) }), []);
  assert.deepEqual(getTaskStatusPartitions({ HERMES_STATUS_SOURCE: 's', HERMES_STATUS_PROFILE: 'default', HERMES_STATUS_UI_PROFILE: '' }),
    [{ source: 's', profile: 'default', uiProfile: '' }]);
});

test('a historical-only failure is not labeled finished', () => {
  const failed = sessionTaskStatus({ status: 'fresh', tasks: [{ historical: true, state: 'failed', session_id: 's', kind: 'turn' }] }, 's');
  assert.match(failed.label, /Earlier run failed/);
  assert.equal(failed.tone, 'failure');
  const unknown = sessionTaskStatus({ status: 'fresh', tasks: [{ historical: true, state: 'unknown', session_id: 's', kind: 'turn' }] }, 's');
  assert.match(unknown.label, /Status unknown/);
  assert.doesNotMatch(unknown.label, /finished/i);
});

test('a complete root outranks a stale local running fence for that same root', () => {
  const now = Date.now();
  const certificate = { version: 1, scope: 'local-legacy-tui', observed_at: now / 1000, expires_at: now / 1000 + 30, sessions: [{ session_id: 's', root_id: 'run', closed: true, first_revision: 1, through_revision: 2 }] };
  const source = { collector_heartbeat: new Date(now).toISOString(), producer_health: 'alive', coverage: true, applied_cursor: 2, certificate, gaps: [] };
  const snapshot = projectTaskStatus(source, [{ kind: 'turn', task_id: 'run', session_id: 's', state: 'complete', revision: 2 }], now);
  const fenced = { ...snapshot, localFences: [{ session_id: 's', rootId: 'run', running: true, outcome: null, generation: 1 }] };
  assert.doesNotMatch(sessionTaskStatus(fenced, 's').label, /^Working/);
  assert.equal(sessionTaskStatus(fenced, 's').tone, 'complete');
});

test('persisted input waits take priority over background work without prompt data', () => {
  const snapshot = { status: 'fresh', tasks: [
    { kind: 'turn', session_id: 's', state: 'running' },
    { kind: 'input_approval', session_id: 's', state: 'queued' },
  ] };
  assert.match(sessionTaskStatus(snapshot, 's').label, /Approval needed/);
  snapshot.tasks[1].kind = 'input_clarify';
  assert.match(sessionTaskStatus(snapshot, 's').label, /Reply needed/);
  snapshot.tasks[1].state = 'complete';
  assert.match(sessionTaskStatus(snapshot, 's').label, /Working/);
});

 test('fresh certified local run finishes only with its explicit completed root', () => {
  const now = Date.now();
  const certificate = {version:1,scope:'local-legacy-tui',observed_at:now/1000,expires_at:now/1000+30,sessions:[{session_id:'s',root_id:'run',closed:true,first_revision:1,through_revision:2}]};
  const source = {collector_heartbeat:new Date(now).toISOString(),producer_health:'alive',coverage:true,applied_cursor:2,certificate,gaps:[]};
  const snapshot = projectTaskStatus(source,[{kind:'turn',task_id:'run',session_id:'s',state:'complete',revision:2}],now);
  assert.equal(sessionTaskStatus(snapshot,'s').tone,'complete');
 });

 test('certificate rejects stale, missing root, unresolved work and respects run boundary', () => {
  const now=Date.now(); const proof={version:1,scope:'local-legacy-tui',observed_at:now/1000,expires_at:now/1000+30,sessions:[{session_id:'old',root_id:'root',closed:true,first_revision:4,through_revision:8}]};
  const source={collector_heartbeat:new Date(now).toISOString(),producer_health:'alive',coverage:true,applied_cursor:8,certificate:proof,gaps:[],aliases:[{from:'old',to:'tip'}]};
  const root={kind:'turn',task_id:'root',session_id:'old',state:'complete',revision:5};
  const make=(rows)=>projectTaskStatus(source,rows,now);
  assert.equal(sessionTaskStatus(make([root]),'tip').tone,'complete');
  assert.notEqual(sessionTaskStatus(make([{...root,task_id:'other'}]),'tip').tone,'complete');
  assert.notEqual(sessionTaskStatus(make([root,{kind:'delegation',task_id:'child',session_id:'old',state:'unknown',revision:1}]),'tip').tone,'complete');
  assert.equal(sessionTaskStatus(make([root,{kind:'turn',task_id:'old',session_id:'old',state:'failed',revision:1}]),'tip').tone,'complete');
  assert.equal(projectTaskStatus({...source,certificate:{...proof,expires_at:now/1000-1}},[root],now).coverage,false);
  assert.equal(projectTaskStatus({...source,applied_cursor:7},[root],now).coverage,false);
  assert.notEqual(sessionTaskStatus({...make([root]),certificate:{...proof,sessions:[{...proof.sessions[0],closed:false}]}},'tip').tone,'complete');
 });
