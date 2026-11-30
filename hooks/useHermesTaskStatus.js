'use client';
import { useEffect, useState } from 'react';
import { getLocalStore } from '@/lib/cache/localStore';
import { fenceTaskStatus } from '@/lib/hermes/taskStatusProjection';

export function useHermesTaskStatus(partition, localFences) {
  // Identity comes from this page's server-rendered allowlist, not a previous
  // browser cache index. A backend/config switch cannot flash another source.
  const source = partition?.source;
  const profile = partition?.profile;
  const uiProfile = partition?.uiProfile;
  const key = partition ? JSON.stringify([source, profile, uiProfile]) : null;
  const [value, setValue] = useState({ key: null, snapshot: null });
  useEffect(() => {
    if (!key) return;
    let active = true;
    let inFlight = false;
    let serverObserved = false;
    let controller;
    const store = getLocalStore();
    const id = `task-status:v1:${encodeURIComponent(key)}`;
    const matches = (snapshot) => snapshot?.source === source && snapshot.profile === profile &&
      snapshot.uiProfile === uiProfile && Array.isArray(snapshot.tasks);
    async function run() {
      try {
        const cached = await store.getRecord('agent', id);
        if (active && !serverObserved && matches(cached?.data)) {
          setValue({ key, snapshot: { ...cached.data, status: 'stale', coverage: false } });
        }
      } catch { /* cache is optional */ }
      await refresh();
    }
    async function refresh() {
      if (!active || inFlight) return;
      inFlight = true;
      controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10000);
      try {
        const response = await fetch(`/api/hermes/task-status?profile=${encodeURIComponent(uiProfile)}`, { cache: 'no-store', signal: controller.signal });
        if (!response.ok) throw Error('unavailable');
        const snapshot = await response.json();
        if (!active) return;
        serverObserved = true;
        if (!matches(snapshot)) {
          setValue({ key, snapshot: { status: 'unconfigured', coverage: false, tasks: [] } });
          return;
        }
        setValue({ key, snapshot });
        try {
          await store.putRecord({ category: 'agent', id, kind: 'task-status', data: snapshot, size: JSON.stringify(snapshot).length, priority: 1 });
        } catch { /* cache failure cannot invalidate a successful server read */ }
      } catch { if (active) setValue((current) => current.key === key ? { key, snapshot: { ...(current.snapshot || {}), status: 'stale', coverage: false } } : current); }
      finally { clearTimeout(timeout); inFlight = false; }
    }
    run();
    const visibleRefresh = () => { if (document.visibilityState !== 'hidden') refresh(); };
    const timer = setInterval(visibleRefresh, 15000);
    document.addEventListener('visibilitychange', visibleRefresh);
    window.addEventListener('focus', visibleRefresh);
    return () => {
      active = false; controller?.abort(); clearInterval(timer);
      document.removeEventListener('visibilitychange', visibleRefresh);
      window.removeEventListener('focus', visibleRefresh);
    };
  }, [source, profile, uiProfile, key]);
  return key && value.key === key ? fenceTaskStatus(value.snapshot, localFences, uiProfile) : null;
}
