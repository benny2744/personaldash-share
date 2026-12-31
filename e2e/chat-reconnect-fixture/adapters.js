import { useEffect, useRef, useState } from 'react';

export const calls = [];
export const protocol = [];
export const control = { mode: 'normal' };

const SAVED = '**Saved answer** [link](https://example.invalid) ![picture](https://example.invalid/a.png)\n\n' + 'Scrollable saved history.\n\n'.repeat(100);

function createRuntime(profile) {
  // Hermes names the profile that serves each history page.
  const served = profile || 'default';
  const page = (id, messages) => ({ session_id: id, profile: served, messages });
  return {
    descriptor: { profile }, connectionState: 'open',
    onServerRequest: () => () => {},
    sessions: {
      create: async () => {
        calls.push({ method: 'create', profile });
        const id = profile ? 'work-new' : 'A';
        return { session_id: id, stored_session_id: id };
      },
      delete: async () => {},
      getLatestDescendant: async id => control.mode === 'cold' && id === 'B' ? control.lookup.promise : control.mode === 'tip' ? { session_id: 'B' } : null,
      getLatestMessages: async id => page(id, control.mode === 'cold' && id === 'B' ? [{ id: 1, role: 'assistant', content: SAVED }] : []),
      resume: async id => {
        protocol.push({ method: 'resume', id });
        if (control.mode === 'cold') return { session_id: 'live-B', session_key: 'B', resumed: 'B', running: false };
        if (control.mode === 'missing') return { session_id: 'B-live', running: false };
        if (control.mode === 'changed') return { session_id: 'B-live', stored_session_id: 'B', running: false };
        if (control.mode === 'rotation') return { session_id: 'A-live-2', stored_session_id: 'A', running: false };
        return { session_id: id, stored_session_id: id, running: false };
      },
      get: async () => ({ message_count: 0 }),
      getMessages: async (id, options = {}) => {
        protocol.push({ method: 'canonical', id });
        if (control.history) await control.history.promise;
        const messages = control.mode === 'cold' && id === 'B' ? [{ id: 2, role: 'assistant', content: 'Canonical answer' }] : control.history ? control.cache?.[id]?.messages || [] : [];
        return { ...page(id, messages), pagination: { limit: options.limit, offset: options.offset, order: 'oldest', returned: messages.length } };
      },
      usage: async () => ({}),
    },
    prompt: {
      attachImage: async (...args) => { calls.push({ method: 'attachImage', args }); },
      submit: async (...args) => { calls.push({ method: 'submit', args }); },
      submitImages: async (...args) => { calls.push({ method: 'submitImages', args }); },
    },
    activity: { list: async () => ({ subagents: [] }) }, commands: {},
  };
}
export function createHermesRuntime({ profile = '' } = {}) { return createRuntime(profile); }
export function useHermesConnection({ runtime, onConnectionState }) {
  const callback = useRef(onConnectionState);
  callback.current = onConnectionState;
  useEffect(() => {
    control.emitState = state => callback.current(state);
    callback.current('open');
    return () => { delete control.emitState; };
  }, [runtime]);
  return { ensureConnected: async () => {} };
}
const noopAsync = async () => {};
const noop = () => {};
const listeners = new Set();
const denied = new Set();
export const profileAuthorizationDenied = profile => denied.has(profile ?? '');
export const clearProfileAuthorizationDenial = profile => denied.delete(profile ?? '');
export function subscribeAuthorizationDenial(listener) { listeners.add(listener); return () => listeners.delete(listener); }
export function denyProfileAuthorization(profile) {
  const key = profile ?? '';
  denied.add(key);
  for (const listener of listeners) listener(key);
}
export function useHermesSessions({ profile = '' } = {}) {
  const [query, setQuery] = useState('');
  return { sessions: profile ? [{ id: 'W', title: 'Work session' }] : [{ id: 'B', title: 'Session B' }],
    query, setQuery, pinnedIds: [], togglePin: noop, searching: false, startInitialList: noop,
    refreshSessions: noopAsync, refreshPins: noopAsync, removeSession: noopAsync, renameSession: noopAsync };
}
export function useProfileSectionRefresh(active, { setQuery, refreshSessions, refreshPins }) {
  const previous = useRef(active);
  useEffect(() => { const changed = previous.current !== active; previous.current = active;
    if (changed) setQuery('');
    if (!active) { void refreshSessions(changed ? '' : undefined); void refreshPins(); }
  }, [active, setQuery, refreshSessions, refreshPins]);
}
export function useHermesProfiles() { return { profiles: [{ name: 'default', displayName: 'Default', isDefault: true }, { name: 'Work', displayName: 'Work' }] }; }
export function useHermesModels() { return { switching: false, queued: false, models: { groups: [] }, handleModelEvent() {}, settlePendingSwitch: async () => {} }; }
export function useNativeActivity() { return {}; }
export function getLocalStore() { return {}; }
export async function readTranscript(_store, id) { return control.cache?.[id] || null; }
export async function writeTranscript() {}
export async function deleteTranscript() {}
export async function deleteProfileTranscripts() {}
export function markSync() {}
