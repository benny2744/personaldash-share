// Catalogs are per runtime (and thus profile) and live session. Invalidation
// removes in-flight entries as well, so their late results cannot be reused.
export function createCommandCatalogCache() {
  const runtimes = new WeakMap();
  function scope(runtime) {
    let entries = runtimes.get(runtime);
    if (!entries) { entries = new Map(); runtimes.set(runtime, entries); }
    return entries;
  }
  return {
    invalidate(runtime) { scope(runtime).clear(); },
    async load(runtime, sessionId) {
      const entries = scope(runtime);
      const key = sessionId || '';
      if (entries.has(key)) return entries.get(key);
      const pending = Promise.resolve().then(() => runtime.commands.catalog(key || undefined))
        .then((value) => {
          if (entries.get(key) !== pending) return null;
          if (!value || typeof value !== 'object' || Array.isArray(value)) entries.delete(key);
          return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
        }, () => {
          if (entries.get(key) === pending) entries.delete(key);
          return null;
        });
      entries.set(key, pending);
      return pending;
    },
  };
}
