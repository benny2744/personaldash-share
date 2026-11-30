import { validCertificate } from './taskStatusCertificate.js';

export function projectTaskStatus(source, tasks, now = Date.now()) {
  if (!source) return { status: 'unconfigured', coverage: false, tasks: [] };
  const heartbeat = new Date(source.collector_heartbeat).getTime();
  const collectorFresh = Number.isFinite(heartbeat) && now - heartbeat < 45000 && heartbeat <= now + 5000;
  const producerHealth = ['alive', 'dead', 'unknown'].includes(source.producer_health) ? source.producer_health : 'unknown';
  const status = !collectorFresh ? 'stale' : producerHealth === 'alive' ? 'fresh' : 'uncertain';
  const gaps = Array.isArray(source.gaps) ? source.gaps : [];
  const coverage = status === 'fresh' && source.coverage === true && !gaps.length &&
    validCertificate(source.certificate, source.applied_cursor, now) && Number(source.task_count ?? tasks.length) <= 500;
  return { status, coverage, certificate: coverage ? source.certificate : {}, producerHealth, collectorFresh,
    syncedAt: source.collector_heartbeat, epoch: source.epoch, revision: source.applied_cursor,
    source: source.source_id, profile: source.profile, gaps,
    aliases: Array.isArray(source.aliases) ? source.aliases : [], tasks };
}
// Aliases are flattened, partition-scoped canonical metadata, not session ancestry.
export function displaySessionId(snapshot, sessionId) {
  const alias = (snapshot?.aliases || []).find((a) => a.from === sessionId);
  return alias?.to || sessionId;
}
// Apply only in memory, after partition validation. Never cache a local fence as
// backend evidence. Every consumer, including tracked sidebar rows, receives it.
export function fenceTaskStatus(snapshot, fences = {}, uiProfile = '') {
  if (!snapshot) return snapshot;
  const selected = new Map();
  for (const [key, fence] of Object.entries(fences || {})) {
    const [profile, session] = JSON.parse(key);
    if (profile !== uiProfile) continue;
    const owner = displaySessionId(snapshot, session);
    if (!selected.has(owner) || selected.get(owner).generation < fence.generation)
      selected.set(owner, { ...fence, session_id: owner });
  }
  const sessions = (snapshot.certificate?.sessions || []).filter((proof) => {
    const fence = selected.get(displaySessionId(snapshot, proof.session_id));
    return !fence || fence.rootId === proof.root_id;
  });
  return { ...snapshot, certificate: { ...snapshot.certificate, sessions },
    coverage: snapshot.coverage && sessions.length > 0, localFences: [...selected.values()] };
}
export function sessionTaskStatus(snapshot, sessionId) {
  if (!sessionId || !snapshot?.tasks) return null;
  const owner = displaySessionId(snapshot, sessionId);
  const tasks = snapshot.tasks.filter((t) => t.historical ? t.session_id === sessionId : displaySessionId(snapshot, t.session_id) === owner);
  if (!tasks.length) return null;
  const fresh = snapshot.status === 'fresh';
  const proof = fresh && snapshot.coverage && !snapshot.truncated && validCertificate(snapshot.certificate, snapshot.revision)
    ? snapshot.certificate.sessions.find((s) => displaySessionId(snapshot, s.session_id) === owner) : null;
  const root = proof && tasks.find((t) => !t.historical && t.kind === 'turn' && t.task_id === proof.root_id && Number(t.revision) >= proof.first_revision);
  const local = snapshot.localFences?.find((fence) => fence.session_id === owner);
  if (local?.outcome === 'failed') return { tone: 'failure', label: 'Failed' };
  if (local?.outcome === 'interrupted') return { tone: 'neutral', label: 'Interrupted' };

  // Earlier failures do not poison a later root, but unresolved older work still blocks.
  const relevant = tasks.filter((t) => !t.historical && (!proof || Number(t.revision) === 0 || Number(t.revision) >= proof.first_revision ||
    ['running','queued','unknown'].includes(t.state) || ['pending','unknown','dropped'].includes(t.delivery)));
  const active = relevant.filter((t) => ['running', 'queued'].includes(t.state));
  const input = active.find((t) => t.kind?.startsWith('input_'));
  const services = Array.isArray(snapshot.certificate?.services) ? snapshot.certificate.services : [];
  const service = (t) => t.kind === 'terminal' && services.includes(t.task_id);
  const finite = active.filter((t) => !service(t));
  const staleLocalRunning = Boolean(local?.running && local.rootId && tasks.some((t) =>
    !t.historical && t.task_id === local.rootId && t.state === 'complete'));
  let label; let tone = 'neutral'; let certified = false;
  if (input) {
    label = input.kind === 'input_approval' ? 'Approval needed' : input.kind === 'input_clarify' ? 'Reply needed' : 'Input needed'; tone = 'attention';
  } else if (local?.running && !staleLocalRunning) {
    label = 'Working'; tone = 'working';
  } else if (finite.some((t) => t.kind === 'turn')) {
    label = 'Working'; tone = 'working';
  } else if (finite.length) {
    label = `Background work · ${finite.length} active`; tone = 'working';
  } else if (relevant.some((t) => t.state === 'unknown' || t.delivery === 'unknown')) {
    label = 'Status unknown';
  } else if (relevant.some((t) => t.delivery === 'pending')) {
    label = 'Results awaiting delivery';
  } else if (relevant.some((t) => t.state === 'failed')) {
    label = 'Tracked work finished with errors'; tone = 'failure';
  } else if (relevant.some((t) => t.state === 'interrupted')) {
    label = 'Tracked work stopped';
  } else if (relevant.some((t) => t.delivery === 'dropped')) {
    label = 'Execution finished · result delivery dropped'; tone = 'failure';
  } else if (proof && !proof.closed) {
    label = 'Working · settling'; tone = 'working';
  } else if (proof?.closed && root?.state === 'complete' && relevant.every((t) => t.state === 'complete' || service(t) && ['running','queued'].includes(t.state))) {
    const count = active.filter(service).length;
    label = count ? `Local finite work finished · ${count} services running` : 'All local tracked work finished';
    tone = 'complete'; certified = true;
  } else if (active.length) {
    label = `Background work · ${active.length} active`; tone = 'working';
  } else if (local && !proof) {
    label = 'Synchronizing tracked status';
  } else if (!relevant.length && tasks.some((t) => t.historical && t.state === 'failed')) {
    label = 'Earlier run failed'; tone = 'failure';
  } else if (!relevant.length && tasks.some((t) => t.historical && (t.state === 'unknown' || t.delivery === 'unknown'))) {
    label = 'Status unknown';
  } else {
    label = 'Tracked executions finished';
  }
  return { tone: fresh ? tone : 'neutral', label, fresh, certified,
    detail: [!fresh ? 'as of last sync' : '', !certified ? 'incomplete coverage' : ''].filter(Boolean).join(' · ') };
}
