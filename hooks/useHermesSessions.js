'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  readSessionList,
  readTranscript,
  writeSessionList,
} from '@/lib/cache/hermesCache';
import {
  prefetchTranscript,
  selectPrefetchTargets,
  transcriptNeedsPrefetch,
  PREFETCH_DELAY_MS,
} from '@/lib/hermes/transcriptPrefetch';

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
  canPrefetch,
}) {
  const [sessions, setSessions] = useState([]);
  const [sessionsLoading, setSessionsLoading] = useState(true);
  const [sessionsError, setSessionsError] = useState(null);
  const [query, setQuery] = useState('');
  const [pinnedIds, setPinnedIds] = useState([]);
  const [searching, setSearching] = useState(false);

  const queryRef = useRef(query);
  const submittedQueryRef = useRef('');
  const listGenerationRef = useRef(0);
  const listAliveRef = useRef(false);
  const listWritesRef = useRef(new Map());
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
      const isCurrent = () =>
        prefetchRunRef.current === run &&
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
              if (!transcriptNeedsPrefetch(cached, row) || prefetchFlightsRef.current.has(key)) continue;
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
                onSnapshot: (messages, title) => onPrefetchSnapshot?.(sessionId, messages, title, reqRuntime, reqProfile),
              });
              prefetchFlightsRef.current.set(key, flight);
              try { await flight; } finally {
                if (prefetchFlightsRef.current.get(key) === flight) prefetchFlightsRef.current.delete(key);
              }
            } catch {
              // Best-effort: leave the cache as-is for this session.
            }
          }
        },
        PREFETCH_DELAY_MS,
      );
    },
    [cacheStore, profile, runtime, onPrefetchSnapshot, canPrefetch],
  );

  // Prefetch work never survives a profile/runtime swap or unmount.
  useEffect(() => {
    cancelPrefetch();
    return cancelPrefetch;
  }, [cancelPrefetch, runtime, profile]);

  // A profile switch swaps the runtime instance. Drop the previous profile's
  // list immediately so its sessions never flash under the new profile, and
  // let the in-flight guard below discard any late result from the old runtime.
  useEffect(() => {
    runtimeRef.current = runtime;
    profileRef.current = profile;
    listAliveRef.current = true;
    initialListRef.current = null;
    submittedQueryRef.current = String(queryRef.current || '').trim();
    setSessions([]);
    setSessionsLoading(true);
    setSessionsError(null);
    pinnedIdsRef.current = [];
    pinVersionRef.current += 1;
    setPinnedIds([]);
    setSearching(false);
    return () => {
      listAliveRef.current = false;
      listGenerationRef.current += 1;
    };
  }, [runtime, profile]);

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
      const cacheProfile = reqProfile || 'default';
      if (!listAliveRef.current || runtimeRef.current !== reqRuntime || profileRef.current !== reqProfile) return;
      if (!initial && search === undefined && runtime.connectionState === 'open' && initialListRef.current) {
        const flight = initialListRef.current;
        if (flight.generation === listGenerationRef.current) {
          if (!submittedQueryRef.current && !flight.applied) {
            const cached = await readSessionList(cacheStore(), reqProfile).catch(() => null);
            if (listAliveRef.current && runtimeRef.current === reqRuntime && profileRef.current === reqProfile &&
                listGenerationRef.current === flight.generation && !submittedQueryRef.current && !flight.applied && cached?.sessions?.length) {
              setSearching(false); setSessions(cached.sessions); setSessionsError(null);
            }
          }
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
      if (search !== undefined) submittedQueryRef.current = String(search || '').trim();
      const submitted = submittedQueryRef.current;
      const generation = ++listGenerationRef.current;
      cancelPrefetch();
      const isCurrent = () =>
        listAliveRef.current && listGenerationRef.current === generation &&
        runtimeRef.current === reqRuntime && profileRef.current === reqProfile;
      const searching = Boolean(submitted);
      // Local-first: cached session list renders immediately (never for search
      // results — those are always live).
      if (!searching && !initial && runtime.connectionState === 'open') {
        await listWritesRef.current.get(cacheProfile)?.catch(() => {});
        if (!isCurrent()) return;
        const cached = await readSessionList(cacheStore(), reqProfile);
        if (isCurrent() && cached?.sessions?.length) {
          setSearching(false);
          setSessions(cached.sessions);
          setSessionsError(null);
        }
      }
      if (!isCurrent()) return;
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
            setSessions(found);
          }
        } else {
          const result = await runtime.sessions.list({
            limit: 50,
            order: 'recent',
          });
          const list = result.sessions || [];
          if (isCurrent()) {
            setSearching(false);
            setSessions(list);
            if (initialListRef.current?.generation === generation) {
              initialListRef.current.applied = true;
              initialListRef.current.list = list;
            }
            const previous = listWritesRef.current.get(cacheProfile);
            const write = (previous || Promise.resolve()).catch(() => {}).then(() => {
              if (isCurrent()) return writeSessionList(cacheStore(), list, reqProfile);
            });
            listWritesRef.current.set(cacheProfile, write);
            try {
              await write;
            } finally {
              if (listWritesRef.current.get(cacheProfile) === write) {
                listWritesRef.current.delete(cacheProfile);
              }
            }
            if (isCurrent()) scheduleTranscriptPrefetch(list);
          }
        }
      } catch (error) {
        if (isCurrent()) setSessionsError(error.message || String(error));
        return false;
      } finally {
        if (isCurrent()) setSessionsLoading(false);
      }
      return true;
    },
    [cacheStore, cancelPrefetch, profile, runtime, scheduleTranscriptPrefetch],
  );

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
      if (!listAliveRef.current || ownerRef.current !== owner) return;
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
    [refreshSessions, runtime, profile, owner],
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
    togglePin,
    searching,
  };
}
