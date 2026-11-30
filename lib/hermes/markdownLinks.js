/**
 * Markdown link rewriting + bare-path linkification for chat content.
 *
 * Hermes answers reference files by absolute host paths (`/home/user/brain/…`,
 * `~/exchange/…`) — usually as plain text, occasionally as markdown links —
 * and the dashboard serves no such routes. Known roots are mapped to
 * dashboard URLs (files preview drawer, download endpoints, scratchpad);
 * everything else (external URLs, app routes, Hermes API paths, unmappable
 * host paths) passes through unchanged.
 */

import { linkifyHostPaths } from './linkifyPaths.js';
import {
  hostBrainDir,
  hostExchangeDir,
  hostPrefix,
  scratchpadPath,
} from '@/lib/hostPaths';
import { isPreviewableName } from '@/lib/files/previewTypes';

const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

// Dashboard-owned prefixes that already work or must never be treated as
// vault paths.
const KEPT_PREFIXES = ['/api/', '/hermes', '/_next/'];

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function filesPreviewHref(relPath) {
  return `/files?preview=${encodeURIComponent(relPath)}`;
}

function vaultDownloadHref(relPath) {
  return `/api/vault/download?path=${encodeURIComponent(relPath)}`;
}

function exchangePreviewHref(relPath) {
  return `/files?exchange=${encodeURIComponent(relPath)}`;
}

/**
 * Map a host-absolute path (as Hermes writes it) to a dashboard URL.
 * Host roots come from lib/hostPaths (NEXT_PUBLIC_HOST_HOME + dir names).
 * @param {string} rawPath e.g. "/home/user/brain/notes/Foo.md" or "~/exchange/outputs/x.zip"
 * @returns {string | null} Dashboard href, or null when the path is not servable
 */
export function resolveHostPathHref(rawPath) {
  if (typeof rawPath !== 'string') return null;
  let path = rawPath.trim();
  if (path.startsWith('file://')) {
    path = safeDecode(path.slice('file://'.length).split(/[?#]/, 1)[0]);
  }
  const HOST = hostPrefix();
  if (path.startsWith('~')) {
    path = `${HOST}${path.slice(2)}`;
  }
  if (!path.startsWith(HOST)) return null;

  if (path === scratchpadPath()) {
    return '/chat?chatMode=scratchpad';
  }

  const rel = path.slice(HOST.length);
  const brainDir = `${hostBrainDir()}/`;
  const exchangeDir = `${hostExchangeDir()}/`;
  if (rel.startsWith(brainDir)) {
    const vaultRel = rel.slice(brainDir.length);
    if (!vaultRel) return null;
    return isPreviewableName(vaultRel)
      ? filesPreviewHref(vaultRel)
      : vaultDownloadHref(vaultRel);
  }
  if (rel.startsWith(exchangeDir)) {
    const exchangeRel = rel.slice(exchangeDir.length);
    if (!exchangeRel) return null;
    return isPreviewableName(exchangeRel)
      ? exchangePreviewHref(exchangeRel)
      : `/api/exchange/download?path=${encodeURIComponent(exchangeRel)}`;
  }
  return null;
}

/**
 * Map a markdown link destination to the URL the dashboard should open.
 * Previewable vault files (markdown, PDF, images, text, media) open the
 * files preview drawer; other vault files download; host-absolute paths map
 * via resolveHostPathHref. External URLs,
 * app routes, Hermes API paths, and in-page anchors pass through unchanged.
 * @param {string | undefined} href Raw destination as written in the markdown
 * @returns {string | undefined} Destination for the rendered <a>
 */
export function vaultViewerHref(href) {
  if (typeof href !== 'string' || href === '') return href;

  // file:// URIs (Hermes emits these for local artifacts) map via the host
  // path resolver when they point at servable roots. Checked before the
  // generic scheme guard, which would otherwise pass them through.
  if (href.startsWith('file://')) {
    return resolveHostPathHref(href) ?? href;
  }

  if (
    href.startsWith('#') ||
    href.startsWith('//') ||
    SCHEME_RE.test(href) ||
    KEPT_PREFIXES.some((prefix) => href.startsWith(prefix))
  ) {
    return href;
  }

  const pathPart = safeDecode(href.split(/[?#]/, 1)[0]);

  // Host-absolute and ~-prefixed destinations: map known roots, else leave.
  if (pathPart.startsWith(hostPrefix()) || pathPart.startsWith('~/')) {
    return resolveHostPathHref(pathPart) ?? href;
  }

  if (!/\.[a-z0-9]{1,5}$/i.test(pathPart)) return href;

  const normalized = pathPart.replace(/^\.?\//, '');
  if (!normalized || normalized === '.md' || normalized.endsWith('/.md')) {
    return href;
  }
  return isPreviewableName(normalized)
    ? filesPreviewHref(normalized)
    : vaultDownloadHref(normalized);
}

/**
 * Wrap bare, servable host paths in markdown-link AST nodes. Used by the
 * rehype linkifier; exported for tests.
 * @param {string} text
 * @returns {Array<{type: 'text', value: string} | {type: 'link', value: string, path: string, href: string}>}
 */
export function splitLinkifiedHostPaths(text) {
  return linkifyHostPaths(text, resolveHostPathHref);
}
