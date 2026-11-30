/**
 * Pure merge of Hermes session usage sources for the chat Session stats panel.
 *
 * Three sources, different lifetimes:
 *  - `usage`    — live gateway snapshots (`session.usage` ticks,
 *                 `message.complete`); agent counters are runtime-only and
 *                 start at 0 when an agent (re)attaches, so they never include
 *                 pre-attach history.
 *  - `cold`     — REST `GET /api/sessions/:id` row from state.db; lifetime
 *                 token/cost/count columns flushed per turn.
 *  - `baseline` — live snapshot captured at resume; the delta above it counts
 *                 post-resume activity without double-counting history.
 *
 * Displayed accumulative fields are `cold + max(0, live - baseline)`. The
 * clamp handles re-attach: when counters restart below the baseline the
 * reducer rebases, but a transient regression must never undercount history.
 */

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

// Gateway numeric values must be finite, nonnegative decimal values.
function known(v) {
  if (typeof v !== 'number' && !(typeof v === 'string' && /^(?:\d+(?:\.\d*)?|\.\d+)$/.test(v))) return false;
  return Number.isFinite(Number(v)) && Number(v) >= 0;
}

function knownPercent(v) {
  return known(v) && Number(v) <= 100;
}

function obj(value) {
  return value && typeof value === 'object' ? value : null;
}

/**
 * @param {object|null} usage live gateway usage snapshot
 * @param {object|null} cold REST session row (state.db columns, snake_case)
 * @param {object|null} baseline live usage snapshot captured at resume
 */
export function buildSessionStats(usage, cold, baseline) {
  const u = obj(usage);
  const c = obj(cold);
  const b = obj(baseline) || {};

  const delta = (live, base) => Math.max(0, num(live) - num(base));

  const input = num(c?.input_tokens) + delta(u?.input, b.input);
  const output = num(c?.output_tokens) + delta(u?.output, b.output);
  const reasoning = num(c?.reasoning_tokens) + delta(u?.reasoning, b.reasoning);
  // state.db has no total column; input+output+reasoning matches the
  // gateway's session_total_tokens composition.
  const total = input + output + reasoning;
  const calls = num(c?.api_call_count) + delta(u?.calls, b.calls);

  const cacheRead = num(c?.cache_read_tokens);
  const cacheWrite = num(c?.cache_write_tokens);
  // Cache-hit %: prefer the cold row (covers full history, same formula the
  // gateway uses: cache_read / (input + cache_read + cache_write)); fall back
  // to the live ratio only when no cold cache data exists.
  let cacheHitPct = null;
  const coldPrompt = num(c?.input_tokens) + cacheRead + cacheWrite;
  if (cacheRead > 0 && coldPrompt > 0) {
    cacheHitPct = Math.max(0, Math.min(100, Math.round((cacheRead / coldPrompt) * 100)));
  } else if (knownPercent(u?.cache_hit_pct)) {
    cacheHitPct = Number(u.cache_hit_pct);
  }

  return {
    model: u?.model || c?.model || '',
    contextUsed: num(u?.context_used),
    contextMax: num(u?.context_max),
    contextPercent: num(u?.context_percent),
    contextEstimated: Boolean(u?.context_estimated),
    input,
    output,
    reasoning,
    total,
    cacheRead,
    cacheWrite,
    cacheHitPct,
    calls,
    avgLatencyS: num(u?.avg_latency_s) || null,
    avgTps: num(u?.avg_tps) || null,
    activeSubagents: num(u?.active_subagents),
    compressions: num(u?.compressions),
    estimatedCost: num(c?.estimated_cost_usd) || null,
    actualCost: num(c?.actual_cost_usd) || null,
    messageCount: num(c?.message_count) || null,
    toolCallCount: num(c?.tool_call_count) || null,
  };
}

// Presentation keeps unknown fields distinct from genuine measured zero without
// changing the established cold + post-baseline arithmetic above.
export function selectUsagePresentation(usage, cold, baseline, { connectionState, running, usageFresh = false } = {}) {
  const numericKeys = {
    live: ['input', 'output', 'reasoning', 'calls', 'cache_hit_pct', 'context_used', 'context_max', 'context_percent', 'avg_latency_s', 'avg_tps', 'active_subagents', 'compressions'],
    saved: ['input_tokens', 'output_tokens', 'reasoning_tokens', 'api_call_count', 'cache_read_tokens', 'cache_write_tokens', 'estimated_cost_usd', 'actual_cost_usd', 'message_count', 'tool_call_count'],
  };
  const sanitized = (source, keys) => {
    if (!source || typeof source !== 'object' || Array.isArray(source)) return null;
    const result = { ...source };
    for (const key of keys) {
      const valid = key === 'cache_hit_pct' || key === 'context_percent' ? knownPercent : known;
      if (!valid(result[key])) result[key] = undefined;
    }
    return result;
  };
  const stats = buildSessionStats(
    sanitized(usage, numericKeys.live), sanitized(cold, numericKeys.saved),
    sanitized(baseline, numericKeys.live),
  );
  const has = (key, saved) => known(usage?.[key]) || known(cold?.[saved]);
  const contextMax = known(usage?.context_max) && Number(usage.context_max) > 0 ? Number(usage.context_max) : null;
  const contextUsed = known(usage?.context_used) ? Number(usage.context_used) : null;
  const pct = knownPercent(usage?.context_percent) ? Number(usage.context_percent) : null;
  return {
    ...stats,
    input: has('input', 'input_tokens') ? stats.input : null,
    output: has('output', 'output_tokens') ? stats.output : null,
    total: has('input', 'input_tokens') && has('output', 'output_tokens') ? stats.total : null,
    calls: has('calls', 'api_call_count') ? stats.calls : null,
    contextMax, contextUsed, contextPercent: contextMax ? pct : null,
    gatewayLabel: usage ? (connectionState === 'open' && running && usageFresh ? 'Latest gateway snapshot' : 'Last-known gateway snapshot') : 'Gateway snapshot unavailable',
  };
}
