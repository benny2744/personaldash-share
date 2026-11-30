import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { once } from 'node:events';
import { sessionTaskStatus } from './taskStatusProjection.js';

const python = '/home/user/.hermes/hermes-agent/.venv/bin/python';
const backend = '/home/user/dev/hermes-task-status';
test('live producer through bridge, PostgreSQL and API projection', {skip: !process.env.STATUS_FIXTURE_DATABASE_URL}, async () => {
  assert.match(process.env.STATUS_FIXTURE_DATABASE_URL, /@127\.0\.0\.1:32785\/status_fixture_v2$/);
  let home = await mkdtemp(path.join(process.env.TMPDIR, 'status-proof-'));
  const homes = [home];
  let source = `proof-${process.pid}-${Date.now()}`;
  process.env.DATABASE_URL = process.env.STATUS_FIXTURE_DATABASE_URL;
  process.env.HERMES_STATUS_PARTITIONS = JSON.stringify([{source, profile:'synthetic', uiProfile:''}]);
  let producer = spawn(python, [path.join(backend,'tests/task_status_live_fixture.py'), home], {stdio:['pipe','pipe','inherit']});
  let lines = createInterface({input:producer.stdout})[Symbol.asyncIterator]();
  const command = async (s) => { producer.stdin.write(`${s}\n`); assert.equal((await lines.next()).value,'ok'); };
  try {
    assert.equal((await lines.next()).value, 'ready');
    let config = path.join(home, 'bridge.json');
    await writeFile(config, JSON.stringify({source, profile:'synthetic', python, exporter:path.join(backend,'task_status_outbox.py'), home, services:['service']}));
    const {getTaskStatusPool} = await import('./taskStatusDb.js');
    const {GET} = await import('../../app/api/hermes/task-status/route.js');
    const collect = () => execFileSync('node', ['services/hermes-status-bridge/bridge.mjs','--config',config,'--once'], {env:process.env, timeout:30000});
    const status = async () => { collect(); const response = await GET(new Request('http://localhost/api/hermes/task-status?profile=')); assert.equal(response.status,200); return response.json(); };
    let snap = await status();
    assert.equal(snap.coverage, true, JSON.stringify(snap.gaps));
    assert.match(sessionTaskStatus(snap,'session').label, /Background work/);
    await command('pending'); snap = await status();
    assert.match(sessionTaskStatus(snap,'session').label, /awaiting delivery/);
    await command('delivered'); snap = await status();
    assert.equal(sessionTaskStatus(snap,'session').tone, 'complete');
    // Closed completed root, real terminal exit, native result still queued.
    await command('terminal'); snap = await status();
    assert.equal(snap.coverage, true, JSON.stringify(snap.gaps));
    assert.ok(snap.tasks.some(t => t.kind === 'terminal' && t.state === 'complete' && t.delivery === 'pending'));
    assert.match(sessionTaskStatus(snap,'session').label, /awaiting delivery/);
    assert.notEqual(sessionTaskStatus(snap,'session').tone, 'complete');
    await command('consume-terminal'); snap = await status();
    assert.ok(snap.tasks.some(t => t.kind === 'terminal' && t.delivery === 'delivered'));
    assert.equal(sessionTaskStatus(snap,'session').tone, 'complete');
    // This producer was clean and certified immediately before it died.
    producer.stdin.end(); await once(producer, 'exit');
    snap = await status();
    assert.equal(snap.coverage, false);
    assert.ok(snap.gaps.includes('coverage_runtime_unresolved'), JSON.stringify(snap.gaps));
    assert.notEqual(sessionTaskStatus(snap,'session').tone, 'complete');

    // Native admission and dirty journal use a fresh home and source, not the dead owner.
    home = await mkdtemp(path.join(process.env.TMPDIR, 'status-proof-')); homes.push(home);
    source += '-second';
    process.env.HERMES_STATUS_PARTITIONS = JSON.stringify([{source, profile:'synthetic', uiProfile:''}]);
    config = path.join(home, 'bridge.json');
    await writeFile(config, JSON.stringify({source, profile:'synthetic', python, exporter:path.join(backend,'task_status_outbox.py'), home, services:['service']}));
    producer = spawn(python, [path.join(backend,'tests/task_status_live_fixture.py'), home], {stdio:['pipe','pipe','inherit']});
    lines = createInterface({input:producer.stdout})[Symbol.asyncIterator]();
    assert.equal((await lines.next()).value, 'ready');
    snap = await status(); assert.equal(snap.coverage, true, JSON.stringify(snap.gaps));
    await command('pending');
    await command('delivered');
    await command('service'); snap = await status();
    assert.match(sessionTaskStatus(snap,'session').label, /1 services running/);
    await command('native'); snap = await status();
    assert.equal(snap.coverage, false);
    assert.notEqual(sessionTaskStatus(snap,'session').tone, 'complete');
    await command('dirty'); snap = await status(); assert.equal(snap.coverage, false);
    await getTaskStatusPool().end();
  } finally {
    producer.stdin.end(); if (producer.exitCode === null) await once(producer,'exit');
    for (const fixtureHome of homes) await rm(fixtureHome,{recursive:true,force:true});
  }
});
