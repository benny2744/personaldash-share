#!/usr/bin/env node
// Explicit, opt-in collector. DATABASE_URL is inherited, never passed in argv.
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import { validCertificate } from '../../lib/hermes/taskStatusCertificate.js';

const args = process.argv.slice(2);
const configIndex = args.indexOf('--config');
if (configIndex < 0 || !args[configIndex + 1] || args.some((v, i) => !['--config', '--once'].includes(v) && i !== configIndex + 1)) {
  console.error('Usage: bridge.mjs --config <json> [--once]'); process.exit(2);
}
const cfg = JSON.parse(await readFile(args[configIndex + 1], 'utf8'));
const validId = (s) => typeof s === 'string' && /^[A-Za-z0-9_.-]{1,128}$/.test(s);
if (!validId(cfg.source) || !validId(cfg.profile) || ![cfg.python, cfg.exporter, cfg.home].every((s) => typeof s === 'string' && path.isAbsolute(s)) || !process.env.DATABASE_URL) {
  console.error('Invalid collector configuration'); process.exit(2);
}
if (cfg.services !== undefined && (!Array.isArray(cfg.services) || cfg.services.length > 400 || cfg.services.some((s) => typeof s !== 'string' || !/^[A-Za-z0-9_.:@-]{1,128}$/.test(s)) || new Set(cfg.services).size !== cfg.services.length)) {
  console.error('Invalid services configuration'); process.exit(2);
}
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1,
  connectionTimeoutMillis: 5000, statement_timeout: 10000, query_timeout: 15000 });
// Old dead registrations must not certify a particular task's fate. Until
// producers are task-bound, mixed/absent/dirty evidence remains uncertain.
function producerHealth(page) {
  const health = page.producer_health;
  if (page.dirty || !Array.isArray(health) || !health.length) return 'unknown';
  if (health.every((p) => p.status === 'alive' && Number.isFinite(p.heartbeat) &&
      Date.now() / 1000 - p.heartbeat <= 60 && p.heartbeat <= Date.now() / 1000 + 5)) return 'alive';
  return health.every((p) => p.status === 'dead') ? 'dead' : 'unknown';
}
function readPage(after, snapshot = false) {
  return new Promise((resolve, reject) => {
    const child = spawn(cfg.python, [cfg.exporter, '--home', cfg.home, ...(snapshot ? ['--snapshot'] : ['--after', String(after), '--limit', '200'])], { stdio: ['ignore', 'pipe', 'ignore'] });
    let data = ''; const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (part) => { data += part; if (data.length > 500000) child.kill('SIGKILL'); });
    child.on('error', reject);
    child.on('close', (code) => { clearTimeout(timer); try { if (code !== 0 || data.length > 500000) throw Error(); resolve(JSON.parse(data)); } catch { reject(Error('export failed')); } });
  });
}
async function collect() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("INSERT INTO hermes_status_source(source_id,profile) VALUES($1,$2) ON CONFLICT DO NOTHING", [cfg.source, cfg.profile]);
    const { rows: [source] } = await client.query('SELECT epoch,applied_cursor,retired_epochs FROM hermes_status_source WHERE source_id=$1 AND profile=$2 FOR UPDATE', [cfg.source, cfg.profile]);
    // Probe epoch independently of cursor so a replaced store cannot masquerade as caught up.
    const probe = await readPage(0);
    if (!/^[0-9a-f]{32}$/.test(probe.epoch) || source.retired_epochs.includes(probe.epoch)) throw Error('retired or invalid store');
    let cursor = Number(source.applied_cursor);
    if (!Number.isSafeInteger(cursor) || cursor < 0) throw Error('invalid cursor');
    if (source.epoch !== probe.epoch) {
      if (source.epoch) await client.query('UPDATE hermes_status_source SET retired_epochs=array_append(retired_epochs,$3) WHERE source_id=$1 AND profile=$2', [cfg.source,cfg.profile,source.epoch]);
      // Keep old proven outcomes for audit; only the new epoch is displayed.
      cursor = 0;
    }
    const page = cursor === 0 ? probe : await readPage(cursor);
    if (page.epoch !== probe.epoch || !Array.isArray(page.events) || page.events.length > 200) throw Error('invalid page');
    for (const e of page.events) {
      if (stopping) throw Error('stopping');
      if (!Number.isSafeInteger(e.revision) || e.revision <= cursor) throw Error('invalid sequence');
      await client.query(`INSERT INTO hermes_task_status(source_id,profile,kind,task_id,session_id,parent_id,state,outcome,delivery,epoch,revision,observed_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,to_timestamp($12))
        ON CONFLICT(source_id,profile,epoch,kind,task_id) DO UPDATE SET
        state=CASE WHEN hermes_task_status.kind='terminal' AND hermes_task_status.state='failed' AND EXCLUDED.state='interrupted' THEN 'interrupted'
          WHEN hermes_task_status.state IN ('complete','failed','interrupted') THEN hermes_task_status.state ELSE EXCLUDED.state END,
        outcome=CASE WHEN hermes_task_status.kind='terminal' AND hermes_task_status.state='failed' AND EXCLUDED.state='interrupted' THEN 'interrupted'
          WHEN hermes_task_status.state IN ('complete','failed','interrupted') THEN hermes_task_status.outcome ELSE EXCLUDED.outcome END,
        delivery=CASE WHEN EXCLUDED.delivery='' THEN hermes_task_status.delivery ELSE EXCLUDED.delivery END,
        revision=EXCLUDED.revision,observed_at=EXCLUDED.observed_at
        WHERE hermes_task_status.epoch=EXCLUDED.epoch AND hermes_task_status.revision < EXCLUDED.revision`,
        [cfg.source,cfg.profile,e.kind,e.task_id,e.session_id,e.parent_id,e.state,['complete','failed','interrupted'].includes(e.state) ? e.state : '',e.delivery,page.epoch,e.revision,e.observed_at]);
      cursor = e.revision;
    }
    if (page.lastcursor !== cursor) throw Error('invalid cursor');
    let caughtUp = page.events.length < 200;
    let gaps = [], aliases = [], certificate = {}, coverage = false;
    if (caughtUp) {
      const inventory = await readPage(0, true);
      if (inventory.epoch !== page.epoch || typeof inventory.coverage !== 'boolean' || !Array.isArray(inventory.tasks) || inventory.tasks.length > 1664 || !Array.isArray(inventory.gaps)) throw Error('invalid inventory');
      if (inventory.gaps.some((gap) => typeof gap !== 'string' || !/^[a-z_]{1,80}$/.test(gap))) throw Error('invalid gap metadata');
      gaps = [...new Set(inventory.gaps)].sort();
      if (inventory.coverage && Array.isArray(inventory.certificate?.sessions) && inventory.certificate.sessions.some((s) => Number.isSafeInteger(s.through_revision) && s.through_revision > cursor)) {
        caughtUp = false;
      } else if (inventory.coverage) {
        if (!validCertificate(inventory.certificate, cursor)) throw Error('invalid certificate');
        certificate = { ...inventory.certificate, services: cfg.services || [] };
        coverage = !gaps.length && producerHealth(page) === 'alive';
      }
      const id = (s, optional = false) => typeof s === 'string' && ((optional && !s) || /^[A-Za-z0-9_.:@-]{1,128}$/.test(s));
      if (!Array.isArray(inventory.aliases) || inventory.aliases.length > 1000 || inventory.aliases.some((a) => !a || !id(a.from) || !id(a.to) || a.from === a.to)) throw Error('invalid aliases');
      aliases = inventory.aliases.map(({ from, to }) => ({ from, to }));
      if (new Set(aliases.map((a) => a.from)).size !== aliases.length || aliases.some((a) => aliases.some((b) => b.from === a.to))) throw Error('ambiguous aliases');
      for (const t of caughtUp ? inventory.tasks : []) {
        if (!['turn','delegation','terminal','input_approval','input_clarify','input_sudo','input_secret'].includes(t.kind) || !id(t.task_id) || !id(t.session_id) || !id(t.parent_id, true) || !['queued','running','unknown','complete','failed','interrupted'].includes(t.state) || !['','pending','delivered','dropped','unknown'].includes(t.delivery)) throw Error('invalid inventory row');
        await client.query(`INSERT INTO hermes_task_status(source_id,profile,kind,task_id,session_id,parent_id,state,outcome,delivery,epoch,revision,observed_at)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,0,now())
          ON CONFLICT(source_id,profile,epoch,kind,task_id) DO UPDATE SET
          state=CASE WHEN hermes_task_status.kind='terminal' AND hermes_task_status.state='failed' AND EXCLUDED.state='interrupted' THEN 'interrupted'
            WHEN hermes_task_status.state IN ('complete','failed','interrupted') THEN hermes_task_status.state ELSE EXCLUDED.state END,
          outcome=CASE WHEN hermes_task_status.kind='terminal' AND hermes_task_status.state='failed' AND EXCLUDED.state='interrupted' THEN 'interrupted'
            WHEN hermes_task_status.state IN ('complete','failed','interrupted') THEN hermes_task_status.outcome ELSE EXCLUDED.outcome END,
          delivery=CASE WHEN EXCLUDED.delivery='' THEN hermes_task_status.delivery ELSE EXCLUDED.delivery END,
          observed_at=CASE WHEN (hermes_task_status.state,hermes_task_status.delivery) IS DISTINCT FROM (EXCLUDED.state,EXCLUDED.delivery) THEN now() ELSE hermes_task_status.observed_at END`,
          [cfg.source,cfg.profile,t.kind,t.task_id,t.session_id,t.parent_id,t.state,['complete','failed','interrupted'].includes(t.state) ? t.state : '',t.delivery,page.epoch]);
      }
    }
    await client.query(`UPDATE hermes_status_source SET epoch=$3,applied_cursor=$4,
      collector_heartbeat=CASE WHEN $5 THEN now() ELSE NULL END,producer_health=$6,coverage=$9,gaps=$7,aliases=$8::jsonb,certificate=$10::jsonb
      WHERE source_id=$1 AND profile=$2`, [cfg.source,cfg.profile,page.epoch,cursor,caughtUp,gaps.length ? 'unknown' : producerHealth(page),gaps,JSON.stringify(aliases),coverage && caughtUp,JSON.stringify(coverage && caughtUp ? certificate : {})]);
    await client.query('COMMIT');
    return caughtUp;
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
}
let stopping = false;
process.on('SIGTERM', () => { stopping = true; });
process.on('SIGINT', () => { stopping = true; });
do {
  try {
    // A full page is not a successful complete sync. Drain the backlog without
    // sleeping; readers see a stale source until a bounded page reaches tail.
    let caughtUp = false;
    while (!stopping && !caughtUp) caughtUp = await collect();
  } catch { console.error('Task status collection failed'); if (args.includes('--once')) { process.exitCode = 1; break; } }
  if (args.includes('--once') || stopping) break;
  await new Promise((resolve) => { const stop = () => { clearTimeout(t); process.off('SIGTERM', stop); process.off('SIGINT', stop); resolve(); }; const t = setTimeout(stop, 10000); process.once('SIGTERM', stop); process.once('SIGINT', stop); });
} while (!stopping);
await pool.end();
