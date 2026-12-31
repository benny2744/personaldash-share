/**
 * Saved copies of chats on this device: the last ten in memory and the rest in
 * IndexedDB. A copy is exactly the rows Hermes returned. It is shown straight
 * away, and removed if Hermes denies access.
 */
import { deleteProfileTranscripts, deleteTranscript, readTranscript, writeTranscript } from '@/lib/cache/hermesCache';
import { waitForPrefetchWrites } from '@/lib/hermes/transcriptPrefetch';

const IN_MEMORY = 10;

export function createCopies(getStore) {
  const recent = new Map();
  // Goes up when copies are removed, so a slow write cannot bring one back.
  const removals = new Map();
  const keyOf = (profile, id) => JSON.stringify([profile, id]);
  const removed = (profile, id) => `${removals.get(profile) || 0}:${removals.get(keyOf(profile, id)) || 0}`;
  const bump = key => removals.set(key, (removals.get(key) || 0) + 1);

  function remember(profile, id, copy) {
    const key = keyOf(profile, id);
    recent.delete(key);
    recent.set(key, copy);
    if (recent.size > IN_MEMORY) recent.delete(recent.keys().next().value);
  }

  return {
    remember,
    peek: (profile, id) => recent.get(keyOf(profile, id)) || null,
    async read(profile, id) {
      const before = removed(profile, id);
      const saved = await readTranscript(getStore(), id, profile).catch(() => null);
      if (!saved?.messages?.length || removed(profile, id) !== before) return null;
      return { rows: saved.messages, title: saved.title || '', hasMore: saved.hasMore };
    },
    async save(profile, id, copy, session) {
      remember(profile, id, copy);
      const before = removed(profile, id);
      await waitForPrefetchWrites(profile, id);
      if (removed(profile, id) !== before) return;
      await writeTranscript(getStore(), id, {
        messages: copy.rows, title: copy.title, hasMore: copy.hasMore,
        canonicalCount: copy.rows.length, messageCount: session?.message_count, lastActivityAt: session?.last_activity_at,
      }, { profile }).catch(() => {});
      if (removed(profile, id) !== before) await deleteTranscript(getStore(), id, profile).catch(() => {});
    },
    async remove(profile, id) {
      recent.delete(keyOf(profile, id));
      bump(keyOf(profile, id));
      await waitForPrefetchWrites(profile, id);
      await Promise.resolve().then(() => deleteTranscript(getStore(), id, profile)).catch(() => {});
    },
    async removeAll(profile) {
      for (const key of [...recent.keys()]) if (JSON.parse(key)[0] === profile) recent.delete(key);
      bump(profile);
      await waitForPrefetchWrites(profile);
      await Promise.resolve().then(() => deleteProfileTranscripts(getStore(), profile)).catch(() => {});
    },
  };
}
