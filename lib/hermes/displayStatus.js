import { countPendingDelegations } from './chatReducer.js';
import { formatToolProgress } from './commandStatus.js';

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
  else if (state.running) {
    const toolActive = currentTools(state).some(tool => tool.status === 'running');
    result = { tone: 'working', label: toolActive ? 'Using tools' :
      countPendingDelegations(state.delegations) ? 'Delegating' : 'Working' };
  }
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

// Use only the current turn's tools and still-open children. A child restored
// after reconnect may have no parent turn; never drop it for that reason.
function currentTools(state) {
  if (!state.activeTurnId || !state.running) return [];
  return (state.tools || []).filter(tool => tool.turn_id === state.activeTurnId);
}

function shortName(value) {
  return typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 80) : '';
}

function reportedProgress({ progress, total, percent }) {
  return formatToolProgress({ progress, total, percent });
}

export function selectRunActivity(state) {
  if (state.switching || state.statusUncertain || state.connectionState !== 'open') {
    return { summary: '', steps: [] };
  }
  const tools = currentTools(state);
  const pending = (state.delegations || []).filter(child => !child.terminal);
  const active = tools.filter(tool => tool.status === 'running');
  const completed = tools.filter(tool => tool.status === 'complete');
  const last = active.at(-1);
  const childTool = shortName(pending.findLast(child => child.last_tool)?.last_tool);
  const summary = [
    last && (shortName(last.name) || 'Tool'),
    last && reportedProgress(last),
    state.running && pending.length && pending.length + (pending.length === 1 ? ' subagent' : ' subagents'),
    !last && childTool,
    completed.length && completed.length + (completed.length === 1 ? ' tool completed' : ' tools completed'),
  ].filter(Boolean).join(' · ');
  const steps = tools.slice(-8).map(tool => ({
    name: shortName(tool.name) || 'Tool',
    progress: tool.status === 'running' ? reportedProgress(tool) : '',
    duration: Number.isFinite(tool.duration_s) && tool.duration_s >= 0 ? tool.duration_s.toFixed(1) + 's' : '',
    status: tool.status === 'complete' ? { tone: 'complete', label: 'Complete' }
      : tool.status === 'error' ? { tone: 'failure', label: 'Failed' }
      : tool.status === 'running' ? { tone: 'working', label: 'Running' }
      : { tone: 'neutral', label: 'Unknown' },
  }));
  pending.slice(-4).forEach((child, index) => {
    const name = shortName(child.last_tool);
    steps.push({
      name: 'Subagent ' + (index + 1) + (name ? ' · ' + name : ''),
      status: { tone: 'working', label: child.status === 'spawn_requested' ? 'Requested' : 'Running' },
    });
  });
  return { summary, steps };
}

export function formatRunElapsed(startedAt, now) {
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  const minutes = Math.floor(seconds / 60);
  return (minutes ? minutes + 'm ' : '') + (seconds % 60) + 's';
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
