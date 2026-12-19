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
        profileRef.current === reqProfile;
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
            if (!sessionId) continue;
            try {
              const cached = await readTranscript(
                cacheStore(),
                sessionId,
                reqProfile,
              );
              if (!isCurrent()) return;
              if (!transcriptNeedsPrefetch(cached, row)) continue;
              await prefetchTranscript({
                sessionId,
                sessionRow: row,
                cached,
                fetchMessages: reqRuntime.sessions.getMessages,
                store: cacheStore(),
                profile: reqProfile,
              });
            } catch {
              // Best-effort: leave the cache as-is for this session.
            }
          }
        },
        PREFETCH_DELAY_MS,
      );
    },
    [cacheStore, profile, runtime],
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
    async (search) => {
      const reqRuntime = runtime;
      const reqProfile = profile;
      const cacheProfile = reqProfile || 'default';
      if (!listAliveRef.current || runtimeRef.current !== reqRuntime || profileRef.current !== reqProfile) return;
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
      if (!searching) {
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
      } finally {
        if (isCurrent()) setSessionsLoading(false);
      }
    },
    [cacheStore, cancelPrefetch, profile, runtime, scheduleTranscriptPrefetch],
  );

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
