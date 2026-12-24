import { useEffect, useRef } from 'react';

export const calls = [];
export const protocol = [];
export const control = { mode: 'normal' };
const runtime = {
  descriptor: { profile: '' }, connectionState: 'open',
  onServerRequest: () => () => {},
  sessions: {
    create: async () => ({ session_id: 'A', stored_session_id: 'A' }),
    delete: async () => {},
    getLatestDescendant: async id => control.mode === 'cold' && id === 'B' ? control.lookup.promise : control.mode === 'tip' ? { session_id: 'B' } : null,
    getLatestMessages: async id => ({ session_id: id, profile: 'default', messages: control.mode === 'cold' && id === 'B' ? [{ id: 1, role: 'assistant', content: '**Saved answer** [link](https://example.invalid) ![picture](https://example.invalid/a.png)\n\n- [x] task\n\n<script>unsafe</script>\n\n' + 'Scrollable saved history.\n\n'.repeat(100) }] : [] }),
    resume: async id => {
      protocol.push({ method: 'resume', id });
      if (control.mode === 'cold') return { session_id: 'live-B', session_key: 'B', resumed: 'B', running: false };
      if (control.mode === 'missing') return { session_id: 'B-live', running: false };
      if (control.mode === 'changed') return { session_id: 'B-live', stored_session_id: 'B', running: false };
      if (control.mode === 'rotation') return { session_id: 'A-live-2', stored_session_id: 'A', running: false };
      return { session_id: id, stored_session_id: id, running: false };
    },
    get: async () => control.metadata ? control.metadata.promise : ({ message_count: 0 }),
    getMessages: async (id, options = {}) => { protocol.push({ method: 'canonical', id }); const messages = control.mode === 'cold' && id === 'B' ? [{ id: 2, role: 'assistant', content: 'Canonical answer' }] : []; return { session_id: id, profile: 'default', messages, pagination: { limit: options.limit, offset: options.offset, order: 'oldest', returned: messages.length } }; },
    usage: async () => ({}),
  },
  prompt: {
    attachImage: async (...args) => { calls.push({ method: 'attachImage', args }); },
    submit: async (...args) => { calls.push({ method: 'submit', args }); },
    submitImages: async (...args) => { calls.push({ method: 'submitImages', args }); },
  },
  activity: { list: async () => ({ subagents: [] }) }, commands: {},
};
export function createHermesRuntime() { return runtime; }
export function useHermesConnection({ onConnectionState }) {
  const callback = useRef(onConnectionState);
  callback.current = onConnectionState;
  useEffect(() => {
    control.emitState = state => callback.current(state);
    callback.current('open');
    return () => { delete control.emitState; };
  }, []);
  return { ensureConnected: async () => {} };
}
export function useHermesSessions() { return { sessions: [{ id: 'B', title: 'Session B' }], waitForPrefetchWrite: async () => {}, refreshSessions: async () => {}, removeSession: async () => {}, renameSession: async () => {} }; }
export function useHermesProfiles() { return { profiles: [] }; }
export function useHermesModels() { return { switching: false, queued: false, models: { groups: [] }, handleModelEvent() {}, settlePendingSwitch: async () => {} }; }
export function useNativeActivity() { return {}; }
export function getLocalStore() { return {}; }
export async function readTranscript(_store, id) { return control.cache?.[id] || null; }
export async function writeTranscript() {}
export function decideTranscriptSync() { return 'replace'; }
export function mergeTranscriptTail(a, b) { return [...a, ...b]; }
export function markSync() {}
