/** Unsent text, one draft per chat. A chat that does not exist yet uses `new`. */
import { loadDraft, saveDraft } from '../panelState.js';

export function createDrafts() {
  // Memory comes first, because browser storage can be full or unavailable.
  const drafts = new Map();
  const listeners = new Set();
  // The stored names stay as earlier versions wrote them, so drafts survive an update.
  const keyOf = (profile, id) => (profile ? `profile:${encodeURIComponent(profile)}:${id || 'new'}` : id || 'new');

  function get(profile, id) {
    const key = keyOf(profile, id);
    if (!drafts.has(key)) drafts.set(key, { text: loadDraft(key) });
    return drafts.get(key);
  }
  function put(profile, id, draft) {
    const key = keyOf(profile, id);
    drafts.set(key, draft);
    saveDraft(key, draft.text);
    for (const listener of listeners) listener();
  }

  return {
    get,
    write: (profile, id, text) => put(profile, id, { text }),
    /** Clear a draft that was sent, unless it was edited since `draft` was read. */
    clear(profile, id, draft) {
      if (get(profile, id) === draft) put(profile, id, { text: '' });
    },
    /** Follow a chat to a new ID. A draft already there stays. */
    move(profile, from, to) {
      const draft = get(profile, from);
      if (!draft.text || get(profile, to).text) return;
      put(profile, to, draft);
      put(profile, from, { text: '' });
    },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  };
}
