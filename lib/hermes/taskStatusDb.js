import pg from 'pg';
import { projectTaskStatus } from './taskStatusProjection';
import { getTaskStatusPartitions } from './taskStatusConfig';

export function getTaskStatusPool() {
  if (!process.env.DATABASE_URL) throw Error('Task status database is not configured');
  if (!globalThis.__hermesTaskStatusPool) {
    globalThis.__hermesTaskStatusPool = new pg.Pool({ connectionString: process.env.DATABASE_URL,
      max: 2, connectionTimeoutMillis: 5000, statement_timeout: 5000, query_timeout: 7000 });
  }
  return globalThis.__hermesTaskStatusPool;
}

// Query parameters select only among server-authorized partitions. One SQL
// statement observes health, epoch and tasks at a consistent database snapshot.
export async function readTaskStatus(uiProfile) {
  const partitions = getTaskStatusPartitions();
  const partition = uiProfile === undefined ? partitions[0] : partitions.find((p) => p.uiProfile === uiProfile);
  if (!partition) return { status: 'unconfigured', coverage: false, tasks: [] };
  const result = await getTaskStatusPool().query(`WITH selected_source AS (
      SELECT * FROM hermes_status_source WHERE source_id=$1 AND profile=$2
    ), visible AS (
      SELECT DISTINCT ON (t.kind,t.task_id) t.*, (t.epoch<>s.epoch) AS historical
      FROM hermes_task_status t JOIN selected_source s ON t.source_id=s.source_id AND t.profile=s.profile
      WHERE t.epoch=s.epoch OR t.state IN ('complete','failed','interrupted')
      ORDER BY t.kind,t.task_id,(t.epoch=s.epoch) DESC,
        array_position(s.retired_epochs,t.epoch) DESC NULLS LAST,t.revision DESC
    ) SELECT s.*,
    (SELECT count(*) FROM visible) AS task_count,
    (SELECT COALESCE(json_agg(t), '[]'::json) FROM (
      SELECT kind,task_id,session_id,parent_id,state,outcome,delivery,observed_at,revision,epoch,historical
      FROM visible ORDER BY (state IN ('running','queued','unknown')) DESC,
        historical,observed_at DESC,revision DESC LIMIT 500
    ) t) AS tasks FROM selected_source s`, [partition.source, partition.profile]);
  const source = result.rows[0];
  const snapshot = projectTaskStatus(source, source?.tasks || []);
  return { ...snapshot, ...partition, truncated: Number(source?.task_count || 0) > 500 };
}
