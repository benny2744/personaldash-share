import { useEffect, useRef } from 'react';

export const calls = [];
export const control = { mode: 'normal' };
const runtime = {
  descriptor: { profile: '' }, connectionState: 'open',
  onServerRequest: () => () => {},
  sessions: {
    create: async () => ({ session_id: 'A', stored_session_id: 'A' }),
    delete: async () => {},
    getLatestDescendant: async () => control.mode === 'tip' ? { session_id: 'B' } : null,
    resume: async id => {
      if (control.mode === 'missing') return { session_id: 'B-live', running: false };
      if (control.mode === 'changed') return { session_id: 'B-live', stored_session_id: 'B', running: false };
      if (control.mode === 'rotation') return { session_id: 'A-live-2', stored_session_id: 'A', running: false };
      return { session_id: id, stored_session_id: id, running: false };
    },
    get: async () => ({ message_count: 0 }),
    getMessages: async () => ({ messages: [] }),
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
  useEffect(() => { callback.current('open'); }, []);
  return { ensureConnected: async () => {} };
}
export function useHermesSessions() { return { sessions: [], refreshSessions: async () => {}, removeSession: async () => {}, renameSession: async () => {} }; }
export function useHermesProfiles() { return { profiles: [] }; }
export function useHermesModels() { return { switching: false, queued: false, models: { groups: [] }, handleModelEvent() {}, settlePendingSwitch: async () => {} }; }
export function useNativeActivity() { return {}; }
export function getLocalStore() { return {}; }
export async function readTranscript() { return null; }
export async function writeTranscript() {}
export function decideTranscriptSync() { return 'replace'; }
export function mergeTranscriptTail(a, b) { return [...a, ...b]; }
export function markSync() {}
