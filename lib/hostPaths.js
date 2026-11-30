/** Host filesystem conventions, configured at build time for the adopter. */

/** Display-only paths; reject aliases rather than inventing a host location. */
export function joinHostPath(root, relative) {
  if (typeof root !== 'string' || !root.startsWith('/') || root.includes('\0') ||
      root.split('/').some((part) => part === '.' || part === '..') ||
      typeof relative !== 'string' || !relative || relative.startsWith('/') ||
      relative.includes('\\') || relative.includes('\0') ||
      relative.split('/').some((part) => !part || part === '.' || part === '..')) return null;
  return `${root.replace(/\/+$/, '')}/${relative}`;
}

export function fileHostRoots({ lab = false, home, exchange, vault }) {
  // A container lab path cannot establish the corresponding host location.
  if (lab) return { exchange: null, vault: null };
  return { exchange: joinHostPath(home, exchange), vault: joinHostPath(home, vault) };
}

function envOr(value, fallback) {
  return value && value.trim() ? value.trim() : fallback;
}
function stripSlashes(value) {
  return value.replace(/^\/+|\/+$/g, '');
}
export function hostHome() {
  return envOr(process.env.NEXT_PUBLIC_HOST_HOME, '/home/user').replace(/\/+$/, '');
}
export function hostBrainDir() {
  return stripSlashes(envOr(process.env.NEXT_PUBLIC_HOST_BRAIN_DIR, 'brain'));
}
export function hostExchangeDir() {
  return stripSlashes(envOr(process.env.NEXT_PUBLIC_HOST_EXCHANGE_DIR, 'exchange'));
}
export function hostPrefix() {
  return `${hostHome()}/`;
}
export function scratchpadPath() {
  return envOr(process.env.NEXT_PUBLIC_SCRATCHPAD_PATH, `${hostHome()}/scratchpad.md`);
}
export function hostPathTokenRegex() {
  const escaped = hostHome().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:file://)?(?:${escaped}|~)/[^\\s<>"'` + '\\\\' + `]+`, 'g');
}
