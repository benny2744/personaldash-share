'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  readTranscript,
} from '@/lib/cache/hermesCache';
import {
  prefetchTranscript,
  selectPrefetchTargets,
  transcriptNeedsPrefetch,
  PREFETCH_DELAY_MS,
} from '@/lib/hermes/transcriptPrefetch';

// Shared across all session hooks in this module instance.
const authorizationEpochs = new Map();
const authorizationListeners = new Set();
const deletionListeners = new Set();
const deniedProfiles = new Set();
const authorizationKey = profile => profile ?? '';
export const profileAuthorizationDenied = profile => deniedProfiles.has(authorizationKey(profile));
export const clearProfileAuthorizationDenial = profile => deniedProfiles.delete(authorizationKey(profile));
export const profileAuthorizationEpoch = (profile) => authorizationEpochs.get(authorizationKey(profile)) || 0;
export function subscribeAuthorizationDenial(listener) {
  authorizationListeners.add(listener);
  return () => authorizationListeners.delete(listener);
}
export function denyProfileAuthorization(profile) {
  profile = authorizationKey(profile);
  deniedProfiles.add(profile);
  authorizationEpochs.set(profile, profileAuthorizationEpoch(profile) + 1);
  for (const listener of authorizationListeners) listener(profile);
}

export function useProfileSectionRefresh(active, { setQuery, refreshSessions, refreshPins }) {
  const previousActive = useRef(active);
  useEffect(() => {
    const changed = previousActive.current !== active;
    previousActive.current = active;
    if (changed) setQuery('');
    if (!active) { void refreshSessions(changed ? '' : undefined); void refreshPins(); }
  }, [active, setQuery, refreshSessions, refreshPins]);
}

/**
 * Session list/search/CRUD state for the Hermes chat workspace.
 *
 * Owns only the sidebar-facing list lifecycle; the active-session state and
 * its reducer stay in useHermesChat. The active-session side effects of
 * rename/delete (reducer updates when the current session is affected) are
 * layered on by the facade.
 */
export function useHermesSessions({
  runtime,
  cacheStore,
  profile,
  getActiveSessionIds,
  onPrefetchSnapshot,
  onAuthenticatedRoster,
  onSearchMembership,
  onAuthorizationFailure,
  onSessionDeleted,
  getDeletionGeneration,
  canPrefetch,
}) {
  const [sessions, setSessions] = useState([]);
  const [sessionsLoading, setSessionsLoading] = useState(true);
  const [sessionsError, setSessionsError] = useState(null);
  const [query, setQuery] = useState('');
  const [pinnedIds, setPinnedIds] = useState([]);
  const [searching, setSearching] = useState(false);

  const searchSourceRef = useRef({});
  const queryRef = useRef(query);
  const submittedQueryRef = useRef('');
  const listGenerationRef = useRef(0);
  const listFlightRef = useRef(null);
  const refreshSessionsRef = useRef(null);
  const listAliveRef = useRef(false);
  const initialListRef = useRef(null);
  const prefetchFlightsRef = useRef(new Map());
  const prefetchWritesRef = useRef(new Map());
  const waitForPrefetchWrite = useCallback(async (sessionId) => {
    await prefetchWritesRef.current.get(JSON.stringify([profile, sessionId]))?.catch(() => {});
  }, [profile]);
  const runtimeRef = useRef(runtime);
  const profileRef = useRef(profile);
  const pinnedIdsRef = useRef(pinnedIds);
  const ownerRef = useRef({ runtime, profile });
  if (ownerRef.current.runtime !== runtime || ownerRef.current.profile !== profile)
    ownerRef.current = { runtime, profile };
  const owner = ownerRef.current;
  const pinVersionRef = useRef(0);

  useEffect(() => {
    queryRef.current = query;
  }, [query]);

  // Background transcript prefetch: after a fresh list lands, warm the most
  // recent sessions into the IndexedDB transcript cache so opening them is
  // instant. Best-effort — any failure just means a normal (slower) open.
  const prefetchTimerRef = useRef(null);
  const prefetchRunRef = useRef(0);
  const activeSessionIdsRef = useRef(getActiveSessionIds);

  useEffect(() => {
    activeSessionIdsRef.current = getActiveSessionIds;
  }, [getActiveSessionIds]);

  const cancelPrefetch = useCallback(() => {
    if (prefetchTimerRef.current) {
      clearTimeout(prefetchTimerRef.current);
      prefetchTimerRef.current = null;
    }
    prefetchRunRef.current += 1;
  }, []);

  const scheduleTranscriptPrefetch = useCallback(
    (list) => {
      if (prefetchTimerRef.current) {
        clearTimeout(prefetchTimerRef.current);
      }
      const reqRuntime = runtime;
      const reqProfile = profile;
      const run = ++prefetchRunRef.current;
      const epoch = profileAuthorizationEpoch(reqProfile);
      const deletionGeneration = getDeletionGeneration?.(reqProfile);
      const isCurrent = () =>
        profileAuthorizationEpoch(reqProfile) === epoch && getDeletionGeneration?.(reqProfile) === deletionGeneration && prefetchRunRef.current === run &&
        runtimeRef.current === reqRuntime &&
        profileRef.current === reqProfile && (!canPrefetch || canPrefetch());
      prefetchTimerRef.current = setTimeout(
        async () => {
          prefetchTimerRef.current = null;
          if (!isCurrent()) return;
          const targets = selectPrefetchTargets(list, {
            excludeIds: activeSessionIdsRef.current?.() || [],
          });
          for (const row of targets) {
            if (!isCurrent()) return;
            const sessionId =
              row?.session_id || row?.id || (typeof row === 'string' ? row : null);
            if (!sessionId || activeSessionIdsRef.current?.().includes(sessionId)) continue;
            const key = JSON.stringify([reqProfile, sessionId]);
            if (prefetchFlightsRef.current.has(key)) continue;
            const stillCurrent = () => isCurrent() && !(activeSessionIdsRef.current?.() || []).includes(sessionId);
            try {
              const cached = await readTranscript(
                cacheStore(),
                sessionId,
                reqProfile,
              );
              if (!stillCurrent()) continue;
              if (!transcriptNeedsPrefetch(cached, row)) {
                onPrefetchSnapshot?.(sessionId, cached.messages, cached.title, reqRuntime, reqProfile);
                continue;
              }
              if (prefetchFlightsRef.current.has(key)) continue;
              const flight = prefetchTranscript({
                sessionId,
                sessionRow: row,
                cached,
                fetchMessages: reqRuntime.sessions.getMessages,
                store: cacheStore(),
                profile: reqProfile,
                isCurrent: stillCurrent,
                onWrite: (write) => {
                  prefetchWritesRef.current.set(key, write);
                  void write.finally(() => {
                    if (prefetchWritesRef.current.get(key) === write) prefetchWritesRef.current.delete(key);
                  }).catch(() => {});
                },
                onSnapshot: (messages, title, servingProfile) => onPrefetchSnapshot?.(sessionId, messages, title, reqRuntime, reqProfile, servingProfile),
              });
              prefetchFlightsRef.current.set(key, flight);
              try { await flight; } finally {
                if (prefetchFlightsRef.current.get(key) === flight) prefetchFlightsRef.current.delete(key);
              }
            } catch (error) {
              if (stillCurrent() && /^(401|403):/.test(String(error?.message || ''))) {
                if (onAuthorizationFailure) onAuthorizationFailure(reqProfile);
                else denyProfileAuthorization(reqProfile);
              }
              // Best-effort: leave the cache as-is for this session.
            }
          }
        },
        PREFETCH_DELAY_MS,
      );
    },
    [cacheStore, profile, runtime, onPrefetchSnapshot, canPrefetch, onAuthorizationFailure, getDeletionGeneration],
  );

  useEffect(() => subscribeAuthorizationDenial((deniedProfile) => {
    if (authorizationKey(profileRef.current) !== deniedProfile) return;
    cancelPrefetch();
    onSearchMembership?.(deniedProfile, searchSourceRef.current, []);
    listGenerationRef.current += 1;
    initialListRef.current = null;
    setSessions(previous => previous.length ? [] : previous);
    setSessionsLoading(false);
    setSearching(false);
    setSessionsError('Session authorization failed');
  }), [cancelPrefetch, onSearchMembership]);

  useEffect(() => {
    const onDeleted = (deletedProfile, id, sourceOwner) => {
      if (authorizationKey(profileRef.current) !== authorizationKey(deletedProfile)) return;
      cancelPrefetch();
      const replaceFlight = listFlightRef.current === listGenerationRef.current;
      listGenerationRef.current += 1;
      listFlightRef.current = null;
      initialListRef.current = null;
      onSearchMembership?.(deletedProfile, searchSourceRef.current, null, id);
      setSessions(rows => rows.filter(row => row?.id !== id && row?.session_id !== id));
      setSessionsLoading(false);
      if (replaceFlight && sourceOwner !== ownerRef.current) {
        void refreshSessionsRef.current?.();
      }
    };
    deletionListeners.add(onDeleted);
    return () => deletionListeners.delete(onDeleted);
  }, [cancelPrefetch, onSearchMembership]);

  // Prefetch work never survives a profile/runtime swap or unmount.
  useEffect(() => {
    cancelPrefetch();
    return cancelPrefetch;
  }, [cancelPrefetch, runtime, profile]);

  // A profile switch swaps the runtime instance. Drop the previous profile's
  // list immediately so its sessions never flash under the new profile, and
  // let the in-flight guard below discard any late result from the old runtime.
  useEffect(() => {
    const searchSource = searchSourceRef.current;
    runtimeRef.current = runtime;
    profileRef.current = profile;
    listAliveRef.current = true;
    initialListRef.current = null;
    submittedQueryRef.current = '';
    queryRef.current = '';
    setQuery('');
    setSessions([]);
    setSessionsLoading(true);
    setSessionsError(null);
    pinnedIdsRef.current = [];
    pinVersionRef.current += 1;
    setPinnedIds([]);
    setSearching(false);
    return () => {
      onSearchMembership?.(profile, searchSource, []);
      listAliveRef.current = false;
      listGenerationRef.current += 1;
    };
  }, [runtime, profile, onSearchMembership]);

  const refreshPins = useCallback(async () => {
    const reqRuntime = runtime;
    const reqProfile = profile;
    const version = pinVersionRef.current;
    const isCurrent = () => listAliveRef.current && ownerRef.current === owner &&
      pinVersionRef.current === version && runtimeRef.current === reqRuntime && profileRef.current === reqProfile;
    if (!isCurrent()) return;
    try {
      const response = await fetch(
        `/api/hermes/pins?profile=${encodeURIComponent(reqProfile)}`,
      );
      if (!response.ok) {
        throw new Error(`Failed to load pins (${response.status})`);
      }
      const data = await response.json();
      if (!isCurrent()) return;
      const ids = (data.pins || [])
        .map((pin) => pin.sessionId)
        .filter((id) => typeof id === 'string' && id);
      pinnedIdsRef.current = ids;
      setPinnedIds(ids);
    } catch (error) {
      // Pins are a preference: on failure keep whatever state we had rather
      // than blocking the session list.
      if (isCurrent()) console.warn('[hermes] failed to load pins', error);
    }
  }, [runtime, profile, owner]);

  useEffect(() => {
    refreshPins();
  }, [refreshPins]);

  const refreshSessions = useCallback(
    async (search, initial = false) => {
      const reqRuntime = runtime;
      const reqProfile = profile;
      if (!listAliveRef.current || runtimeRef.current !== reqRuntime || profileRef.current !== reqProfile) return;
      if (!initial && search === undefined && runtime.connectionState === 'open' && initialListRef.current) {
        const flight = initialListRef.current;
        if (flight.generation === listGenerationRef.current) {
          const succeeded = await flight.promise;
          if (initialListRef.current === flight) initialListRef.current = null;
          if (succeeded) {
            if (flight.list && listGenerationRef.current === flight.generation) scheduleTranscriptPrefetch(flight.list);
            return;
          }
          if (!listAliveRef.current || runtimeRef.current !== reqRuntime || profileRef.current !== reqProfile ||
              listGenerationRef.current !== flight.generation) return;
        } else if (initialListRef.current === flight) initialListRef.current = null;
      }
      if (search !== undefined) {
        const nextQuery = String(search || '').trim();
        if (nextQuery !== submittedQueryRef.current) onSearchMembership?.(reqProfile, searchSourceRef.current, []);
        submittedQueryRef.current = nextQuery;
      }
      const submitted = submittedQueryRef.current;
      const generation = ++listGenerationRef.current;
      listFlightRef.current = generation;
      const epoch = profileAuthorizationEpoch(reqProfile);
      const deletionGeneration = getDeletionGeneration?.(reqProfile);
      cancelPrefetch();
      const isCurrent = () =>
        profileAuthorizationEpoch(reqProfile) === epoch && getDeletionGeneration?.(reqProfile) === deletionGeneration && listAliveRef.current && listGenerationRef.current === generation &&
        runtimeRef.current === reqRuntime && profileRef.current === reqProfile;
      const searching = Boolean(submitted);
      setSessionsLoading(true);
      setSessionsError(null);
      try {
        if (searching) {
          const result = await runtime.sessions.search(submitted);
          if (isCurrent()) {
            setSearching(true);
            // Search endpoint returns { results: [...] }; list returns
            // { sessions: [...] }. Never set a non-array (crashes .map).
            const found = Array.isArray(result)
              ? result
              : result?.results || result?.sessions || [];
            onSearchMembership?.(reqProfile, searchSourceRef.current, found);
            setSessions(found);
          }
        } else {
          const result = await runtime.sessions.list({
            limit: 50,
            order: 'recent',
          });
          const list = result.sessions || [];
          if (isCurrent()) {
            onAuthenticatedRoster?.(reqProfile, list);
            setSearching(false);
            setSessions(list);
            if (initialListRef.current?.generation === generation) {
              initialListRef.current.applied = true;
              initialListRef.current.list = list;
            }
            if (isCurrent()) scheduleTranscriptPrefetch(list);
          }
        }
      } catch (error) {
        if (isCurrent() && /^(401|403):/.test(String(error?.message || ''))) {
          if (onAuthorizationFailure) onAuthorizationFailure(reqProfile);
          else denyProfileAuthorization(reqProfile);
        }
        if (isCurrent()) setSessionsError(error.message || String(error));
        return false;
      } finally {
        if (listFlightRef.current === generation) listFlightRef.current = null;
        if (isCurrent()) setSessionsLoading(false);
      }
      return true;
    },
    [cancelPrefetch, profile, runtime, scheduleTranscriptPrefetch, onAuthenticatedRoster, onSearchMembership, onAuthorizationFailure, getDeletionGeneration],
  );

  refreshSessionsRef.current = refreshSessions;

  const startInitialList = useCallback(() => {
    if (initialListRef.current) return initialListRef.current.promise;
    if (submittedQueryRef.current) return;
    const flight = { generation: listGenerationRef.current + 1, applied: false, promise: null };
    initialListRef.current = flight;
    flight.promise = refreshSessions(undefined, true);
    return flight.promise;
  }, [refreshSessions]);

  const renameSession = useCallback(
    async (sessionId, title) => {
      if (!listAliveRef.current || ownerRef.current !== owner) return;
      await runtime.sessions.rename(sessionId, title);
      if (!listAliveRef.current || ownerRef.current !== owner) return;
      await refreshSessions();
    },
    [refreshSessions, runtime, owner],
  );

  const removeSession = useCallback(
    async (sessionId) => {
      if (!listAliveRef.current || ownerRef.current !== owner) return;
      await runtime.sessions.delete(sessionId);
      onSessionDeleted?.(profile, sessionId);
      for (const listener of deletionListeners) listener(profile, sessionId, owner);
      if (!listAliveRef.current || ownerRef.current !== owner) return;
      onSearchMembership?.(profile, searchSourceRef.current, null, sessionId);
      // Best-effort cleanup so deleted sessions don't leave stale pins.
      if (pinnedIdsRef.current.includes(sessionId)) {
        try {
          await fetch('/api/hermes/pins', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              profile,
              sessionId,
              pinned: false,
            }),
          });
        } catch (error) {
          console.warn('[hermes] failed to unpin deleted session', error);
        }
        if (!listAliveRef.current || ownerRef.current !== owner) return;
        pinVersionRef.current += 1;
        const next = pinnedIdsRef.current.filter((id) => id !== sessionId);
        pinnedIdsRef.current = next;
        setPinnedIds(next);
      }
      await refreshSessions();
    },
    [refreshSessions, runtime, profile, owner, onSearchMembership, onSessionDeleted],
  );

  const togglePin = useCallback(async (sessionId) => {
    if (!listAliveRef.current || ownerRef.current !== owner) return;
    const version = ++pinVersionRef.current;
    const current = pinnedIdsRef.current;
    const wasPinned = current.includes(sessionId);
    const next = wasPinned
      ? current.filter((id) => id !== sessionId)
      : [...current, sessionId];
    // Optimistic: the row flips immediately; revert if the server rejects.
    pinnedIdsRef.current = next;
    setPinnedIds(next);
    try {
      const response = await fetch('/api/hermes/pins', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          profile,
          sessionId,
          pinned: !wasPinned,
        }),
      });
      if (!response.ok) {
        throw new Error(
          `Failed to ${wasPinned ? 'unpin' : 'pin'} (${response.status})`,
        );
      }
    } catch (error) {
      if (!listAliveRef.current || ownerRef.current !== owner || pinVersionRef.current !== version) return;
      pinnedIdsRef.current = current;
      setPinnedIds(current);
      console.warn('[hermes] pin toggle failed', error);
    }
  }, [owner, profile]);

  return {
    sessions,
    waitForPrefetchWrite,
    startInitialList,
    sessionsLoading,
    sessionsError,
    query,
    setQuery,
    refreshSessions,
    renameSession,
    removeSession,
    pinnedIds,
    refreshPins,
    togglePin,
    searching,
  };
}
