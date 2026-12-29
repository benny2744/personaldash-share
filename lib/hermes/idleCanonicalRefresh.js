import { canonicalScopeMatches, fetchCanonicalRestSnapshot } from './canonicalRefresh.js';

export function canonicalRefreshEligible(view) {
  const state = view?.state;
  if (!view || !state || view.blocked || view.switching || !view.runtime ||
      !view.liveSessionId || !view.storedSessionId || state.connectionState !== 'open' ||
      state.running || state.switching || state.pendingPrompt || state.approval ||
      state.clarify || state.sudo || state.secret) return false;
  return Array.isArray(state.messages) && Array.isArray(state.tools) &&
    !state.messages.some(message => message.streaming) &&
    !state.tools.some(tool => tool.status !== 'complete' && tool.status !== 'error');
}

// Only a reducer-issued receipt for the still-owned idle view permits caching.
export function canonicalCommitMatches(pending, receipt, view, marker) {
  return Boolean(pending && receipt && marker && pending.marker === marker &&
    ['cache-only', 'adopted'].includes(receipt.mode) &&
    receipt.token === pending.token && receipt.liveSessionId === pending.scope.liveSessionId &&
    receipt.storedSessionId === pending.scope.storedSessionId &&
    receipt.expectedActiveTurnId === pending.expectedActiveTurnId &&
    canonicalScopeMatches(pending.scope, view) && canonicalRefreshEligible(view) &&
    view.state.activeTurnId === pending.expectedActiveTurnId);
}

let sequence = 0;
export function createIdleCanonicalRefresh({ getView, getMarker, onReady, onDeferred, onAuthorizationFailure }) {
  let active = true;
  let flight = null;
  let epoch = 0;

  function signal() {
    if (!active) return;
    const view = getView();
    const marker = getMarker();
    if (!marker || !canonicalRefreshEligible(view) || marker.runtime !== view.runtime ||
        marker.profile !== view.profile || marker.profileGen !== view.profileGen ||
        marker.sessionGen !== view.sessionGen || marker.liveId !== view.liveSessionId ||
        (marker.storedId !== null && marker.storedId !== view.storedSessionId)) return;
    const scope = { runtime: view.runtime, profile: view.profile, profileGen: view.profileGen,
      sessionGen: view.sessionGen, liveSessionId: view.liveSessionId, storedSessionId: view.storedSessionId };
    const turn = view.state.activeTurnId;
    if (flight && flight.marker === marker && flight.turn === turn && canonicalScopeMatches(flight.scope, view)) {
      flight.missed = true;
      return;
    }
    const currentFlight = { marker, scope, turn, missed: false, epoch };
    flight = currentFlight;
    const current = () => {
      if (!active || flight !== currentFlight || getMarker() !== marker) return false;
      const latest = getView();
      return canonicalScopeMatches(scope, latest) && canonicalRefreshEligible(latest) && latest.state.activeTurnId === turn;
    };
    const fetchMessages = (id, options) => scope.runtime.sessions.getMessages(id, options);
    fetchCanonicalRestSnapshot({ storedSessionId: scope.storedSessionId, profile: scope.profile,
      fetchMessages, isCurrent: current, onAuthorizationFailure, maxPages: 8, maxRows: 4000 }).then(snapshot => {
      if (!current()) return;
      if (!snapshot.complete) {
        if (snapshot.status !== 'stale' && onDeferred) onDeferred({ status: snapshot.status });
        return;
      }
      const token = `canonical-refresh-${++sequence}`;
      onReady({ token, scope, marker, snapshot, expectedActiveTurnId: turn,
        action: { type: 'history.canonical', payload: { source: 'rest', complete: true,
          messages: snapshot.messages, liveSessionId: scope.liveSessionId,
          storedSessionId: scope.storedSessionId, expectedActiveTurnId: turn, commitToken: token } } });
    }).catch(() => { /* Local callback failures never retry the fetch. */ }).finally(() => {
      if (flight !== currentFlight) return;
      flight = null;
      if (active && currentFlight.missed) Promise.resolve().then(() => {
        if (active && epoch === currentFlight.epoch) signal();
      });
    });
  }
  return {
    signal,
    activate() { active = true; },
    dispose() { active = false; flight = null; epoch++; },
  };
}
