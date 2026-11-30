// Server-only policy. Never derive lab safety from a browser flag or DB setting.
export const LAB_MODE = process.env.PERSONALDASH_LAB_MODE === 'true';

const READ_ROUTES = [
  /^\/api\/(tasks|projects|ideas|knowledge|meetings|habits|weight|transactions)(\/[^/]+)?$/,
  /^\/api\/(attention|settings|link-suggestions)$/,
  /^\/api\/settings\/[^/]+$/,
  /^\/api\/vault\/(files|note|download)$/,
  /^\/api\/exchange\/(list|download)$/,
  /^\/api\/read-later\/[^/]+\/content$/,
  /^\/api\/hermes\/(bootstrap|pins|task-status)$/,
];

export function labRequestAllowed(pathname, method = 'GET') {
  // Explicit method + path allowlist: future integration endpoints fail closed.
  if (pathname.startsWith('/api/')) {
    return ['GET', 'HEAD'].includes(method) &&
      READ_ROUTES.some((pattern) => pattern.test(pathname)) &&
      !/^\/api\/meetings\/(process|uploads|jobs)(\/|$)/.test(pathname);
  }
  return !/^\/(llm-status|grafana|monitoring|terminal|opencode-frame)(\/|$)/.test(pathname);
}

export async function startLab({ validate, loadIndexer }) {
  validate(); // must finish before even importing anything with side effects
  const { startIndexer } = await loadIndexer();
  await startIndexer();
}
