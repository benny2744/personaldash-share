import { isPreviewableName } from '@/lib/files/previewTypes';
import { hostBrainDir, hostExchangeDir, hostHome, hostPrefix } from '@/lib/hostPaths';
import { linkifyHostPaths } from './linkifyPaths.js';

// Lab isolation contract (docs/LAB.md): only the lab's synthetic roots map.
export const LAB_NATIVE_FILES = {
  gatewayBasePath: '/hermes',
  roots: [
    {
      path: '/home/user/hermes-integration-lab/state/dashboard/vault',
      kind: 'vault',
    },
    {
      path: '/home/user/hermes-integration-lab/state/dashboard/exchange',
      kind: 'exchange',
    },
    { path: '/lab/vault', kind: 'vault' },
    { path: '/lab/exchange', kind: 'exchange' },
  ],
};

/**
 * Production mapping over the live vault/exchange roots (host-side paths, as
 * Hermes writes them in transcripts). Resolved per call from lib/hostPaths.
 */
export function prodNativeFiles() {
  return {
    gatewayBasePath: '/hermes',
    roots: [
      { path: `${hostPrefix()}${hostBrainDir()}`, kind: 'vault' },
      { path: `${hostPrefix()}${hostExchangeDir()}`, kind: 'exchange' },
      { path: `${hostHome()}/.hermes/.hermes/plans`, kind: 'hermes-plan' },
    ],
  };
}

/** Root + gateway-owner config for the native file-link adapter. */
export function nativeFilesConfig(labMode = false) {
  return labMode ? LAB_NATIVE_FILES : prodNativeFiles();
}

function localPath(href) {
  if (typeof href !== 'string' || !href) return null;
  let path = href;
  if (path.startsWith('<') && path.endsWith('>')) path = path.slice(1, -1);
  if (path.startsWith('file://')) {
    path = path.slice(7);
    if (!path.startsWith('/') || path.startsWith('//')) return null;
  }
  if (path.startsWith('~/')) path = `${hostHome()}${path.slice(1)}`;
  try {
    path = decodeURIComponent(path);
  } catch {
    return null;
  }
  // Reject rather than normalize escapes and ambiguous URI delimiters. Hidden
  // segments in approved roots are checked separately from descendants.
  if (!path.startsWith('/') || /[\\\x00-\x1f\x7f%?#]/.test(path)) return null;
  if (
    path
      .split('/')
      .slice(1)
      .some((part) => !part || part === '..' || part === '.')
  )
    return null;
  return path;
}

/** owner must identify the gateway that produced the transcript, not its session id. */
export function createNativeFileAdapters(config = LAB_NATIVE_FILES) {
  const resolveFileLink = (href, owner) => {
    if (owner !== config.gatewayBasePath) return null;
    const path = localPath(href);
    if (!path) return null;
    const root = config.roots.find((item) => path.startsWith(`${item.path}/`));
    if (!root) return null;
    const relative = path.slice(root.path.length + 1);
    if (!relative || relative.split('/').some((part) => part.startsWith('.') || part.toLowerCase() === 'secrets')) return null;
    const encoded = encodeURIComponent(relative);
    if (root.kind === 'vault') {
      return isPreviewableName(relative)
        ? { href: `/files?preview=${encoded}`, kind: 'vault-preview' }
        : {
            href: `/api/vault/download?path=${encoded}`,
            kind: 'vault-download',
          };
    }
    if (root.kind === 'exchange') {
      const name = relative.split('/').pop();
      return isPreviewableName(name)
        ? { href: `/files?exchange=${encoded}`, kind: 'exchange-preview' }
        : {
            href: `/api/exchange/download?path=${encoded}`,
            kind: 'exchange-download',
          };
    }
    if (root.kind === 'hermes-plan' && /\.(?:md|txt)$/i.test(relative)) {
      return { href: `/files?hermes=${encodeURIComponent(path)}`, kind: 'hermes-plan' };
    }
    return null;
  };
  return {
    resolveFileLink,
    // Native markdown renderer must skip links/code/pre/script/style before tokenizing.
    tokenizeFilePaths(text, owner) {
      return linkifyHostPaths(
        text,
        (path) => resolveFileLink(path, owner)?.href ?? null,
        /(?<![\w:/%.~-])(?:(?:file:\/\/)?\/|~\/)[^\s<>"'`\\]+/g,
      );
    },
  };
}
