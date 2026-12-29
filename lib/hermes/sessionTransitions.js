// A newer switch or profile invalidates both pending gateway work and UI writes.
export function createSessionTransitions({
  sessionGenRef, switchingRef, getState, dispatch, dispatchReadiness, restoreDraft, onUnsafeRestore,
}) {
  let pendingReopen = null;
  let stableSnapshot = null;
  const invalidSnapshots = new WeakSet();

  function invalidateSnapshot(id) {
    if (stableSnapshot && (stableSnapshot.storedSessionId === id || stableSnapshot.liveSessionId === id)) {
      invalidSnapshots.add(stableSnapshot);
    }
  }

  function resetForProfile() {
    stableSnapshot = null;
    pendingReopen = ++sessionGenRef.current;
    switchingRef.current = false;
    dispatchReadiness({ type: 'reset' });
  }

  async function onConnected(refresh, listRecent, resume) {
    const generation = sessionGenRef.current;
    await refresh();
    if (pendingReopen !== generation || sessionGenRef.current !== generation) return;
    pendingReopen = null;
    try {
      const list = await listRecent();
      if (sessionGenRef.current !== generation) return;
      const recent = list.sessions?.[0];
      const id = recent?.session_id || recent?.id;
      if (id) await resume(id);
    } catch {
      // Reopening after a profile switch is best-effort.
    }
  }

  function begin({ reconnect = false } = {}) {
    pendingReopen = null;
    const generation = ++sessionGenRef.current;
    const view = getState();
    if (!view.switching) stableSnapshot = view;
    const previous = view.switching && stableSnapshot ? stableSnapshot : view;
    const isCurrent = () => sessionGenRef.current === generation;
    switchingRef.current = true;
    dispatchReadiness({ type: 'begin', generation });
    dispatch({ type: 'session.switching', payload: { previousLiveSessionId: previous.liveSessionId, reconnect } });
    return {
      generation,
      isCurrent,
      bind(payload) {
        if (isCurrent()) dispatch({ type: 'session.bound', payload });
      },
      restore(message, { unsafe = false } = {}) {
        if (!isCurrent()) return;
        if (unsafe || previous.switching || invalidSnapshots.has(previous)) {
          stableSnapshot = null;
          dispatch({ type: 'reset.session' });
          onUnsafeRestore();
        } else {
          dispatch({ type: 'session.restore', payload: previous });
          restoreDraft(previous.storedSessionId || 'new');
        }
        dispatch({ type: 'error', payload: { message } });
      },
      finish() {
        if (!isCurrent()) return;
        switchingRef.current = false;
        dispatchReadiness({ type: 'finish', generation });
      },
    };
  }

  return { begin, resetForProfile, onConnected, invalidateSnapshot };
}
