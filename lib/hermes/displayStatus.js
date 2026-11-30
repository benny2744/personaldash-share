import { countPendingDelegations } from './chatReducer.js';

// Presentation uses only the currently owned reducer state; no unscoped snapshots.
// `persistent` is the fenced task-status projection ({tone,label,fresh,detail?});
// `native` is the live subagent.roster status for this session ({tone,label}).
// Live event/roster evidence may NOT be masked by a bare turn-complete label,
// because delegated background work can outlive the turn that dispatched it.
export function selectDisplayStatus(state, persistent = null, native = null) {
  if (state.switching) return { tone: 'neutral', label: 'Switching session' };
  let result = { tone: 'neutral', label: 'Unknown' };
  if (state.approval) result = { tone: 'attention', label: 'Approval needed' };
  else if (state.clarify) result = { tone: 'attention', label: 'Reply needed' };
  else if (state.secret || state.sudo) result = { tone: 'attention', label: 'Input needed' };
  else if (persistent?.tone === 'attention') result = persistent;
  else if (state.runStatus?.kind === 'compacting') result = { tone: 'working', label: 'Compacting' };
  else if (state.running) result = { tone: 'working', label: 'Working' };
  else {
    const pending = countPendingDelegations(state.delegations);
    const live = pending > 0 || Boolean(native);
    const plural = pending === 1 ? 'subagent' : 'subagents';
    if (state.lastTurnOutcome === 'failed') result = { tone: 'failure', label: pending ? `Failed · ${pending} ${plural} outstanding` : 'Failed' };
    else if (state.lastTurnOutcome === 'interrupted' || state.interrupted) result = { tone: 'neutral', label: pending ? `Interrupted · ${pending} ${plural} outstanding` : 'Interrupted' };
    else if (live || persistent) {
      const label = pending ? `Waiting on subagents · ${pending}` : native?.label || persistent?.label;
      // Working tone requires live evidence (roster poll or observed child
      // frames); the projection already demotes stale reads to neutral and
      // names the degradation in `detail`.
      const tone = live ? 'working' : persistent?.tone || 'neutral';
      const detail = [
        pending && native && native.label !== label ? native.label : '',
        persistent?.detail || '',
      ].filter(Boolean).join(' · ');
      result = { tone, label, ...(detail ? { detail } : {}) };
    } else if (state.lastTurnOutcome === 'complete') result = { tone: 'complete', label: 'Turn complete' };
    else if (state.freshChat === 'created' || (state.freshChat && !state.liveSessionId && !state.storedSessionId)) result = { tone: 'neutral', label: 'Ready' };
  }
  if (state.connectionState !== 'open' || state.statusUncertain) {
    return { tone: 'neutral', label: `Connection uncertain · last known ${result.label.toLowerCase()}` };
  }
  return result;
}

// Only current-turn tool names and local elapsed time; never arguments/output.
export function selectStatusDetail(state, now = Date.now()) {
  if (state.connectionState !== 'open' || state.statusUncertain) return '';
  const elapsed = Number.isFinite(state.runStatus?.startedAt) ? `Elapsed ${Math.max(0, Math.floor((now - state.runStatus.startedAt) / 1000))}s` : '';
  if (state.runStatus && (state.runStatus.kind === 'compacting' || (state.runStatus.kind === 'working' && state.running))) {
    const tool = [...(state.tools || [])].reverse().find((item) => item.status === 'running' && (!state.activeTurnId || item.turn_id === state.activeTurnId));
    const name = typeof tool?.name === 'string' ? tool.name.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 80) : '';
    const child = [...(state.delegations || [])].reverse().find((item) => !item.terminal && item.last_tool);
    const childTool = child?.last_tool && child.last_tool !== name ? `child: ${child.last_tool}` : '';
    return [name, childTool, elapsed].filter(Boolean).join(' · ');
  }
  return elapsed && pendingElapsed(state) ? elapsed : '';
}

function pendingElapsed(state) {
  return countPendingDelegations(state.delegations) > 0 && Boolean(state.runStatus?.startedAt) && state.lastTurnOutcome !== 'complete';
}

export function formatChatTitle(label, title) {
  const bounded = typeof title === 'string' ? title.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 80) : '';
  return `[${label}] ${bounded || 'Hermes Chat'} — WorkDash`;
}

export function createTitleOwner(doc) {
  const original = doc.title;
  const pathname = doc.location?.pathname;
  let owned = null;
  let relinquished = false;
  const isActive = () => !pathname || doc.location?.pathname === pathname;
  // Next may publish route metadata after chat effects. Reassert only while
  // this route still owns the title; never fight the next route's metadata.
  const Observer = doc.defaultView?.MutationObserver;
  const observer = pathname && Observer && doc.head ? new Observer(() => {
    if (!isActive()) { relinquished = true; observer.disconnect(); return; }
    if (!relinquished && owned !== null && doc.title !== owned) doc.title = owned;
  }) : null;
  observer?.observe(doc.head, { subtree: true, childList: true, characterData: true });
  return {
    update(value) {
      if (relinquished || !isActive() || (!pathname && owned !== null && doc.title !== owned)) { relinquished = true; observer?.disconnect(); return; }
      doc.title = value;
      owned = value;
    },
    restore() { observer?.disconnect(); if (isActive() && !relinquished && owned !== null && doc.title === owned) doc.title = original; },
  };
}
