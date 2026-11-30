/**
 * lib/files/previewTypes.js — what the /files page previews inline.
 *
 * Shared by ExchangeBrowser and VaultBrowser so both tabs agree on which
 * entries open the preview sidecar. Text/markdown/images are fetched and
 * rendered in FilePreviewDrawer; PDF/audio/video render straight from the
 * download URL (HTTP Range streaming, no full-file blob download).
 */

const PREVIEWABLE_EXTENSIONS = [
  // text / markdown
  '.md',
  '.markdown',
  '.txt',
  '.csv',
  '.json',
  '.html',
  // images (fetched as blob)
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.svg',
  // rendered from the download URL directly
  '.pdf',
  '.mp3',
  '.m4a',
  '.wav',
  '.ogg',
  '.mp4',
  '.webm',
  '.mov',
];

export function isPreviewableName(name) {
  const lower = String(name ?? '').toLowerCase();
  return PREVIEWABLE_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

// Extensions safe to serve with `Content-Disposition: inline` for direct
// embedding (PDF iframe, media src). HTML/script-capable and archive types
// must stay attachment so they can never execute on the app origin.
const INLINE_SAFE_EXTENSIONS = [
  '.pdf',
  '.mp3',
  '.m4a',
  '.wav',
  '.ogg',
  '.mp4',
  '.webm',
  '.mov',
];

export function isInlineSafeName(name) {
  const lower = String(name ?? '').toLowerCase();
  return INLINE_SAFE_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

/**
 * Content-Disposition value for served files. `disposition=inline` from the
 * request is honored only for embed-safe names (Chrome otherwise forces a
 * download when an attachment response is loaded in an iframe); everything
 * else keeps the download semantics.
 */
export function contentDisposition(filename, { inline = false } = {}) {
  const fallback = filename.replace(/[^\w. -]/g, '_');
  const type = inline ? 'inline' : 'attachment';
  return `${type}; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

export function dispositionFor(searchParams, filename) {
  const inline =
    searchParams.get('disposition') === 'inline' && isInlineSafeName(filename);
  return contentDisposition(filename, { inline });
}

export function isPdfPath(name) {
  return String(name ?? '')
    .toLowerCase()
    .endsWith('.pdf');
}

const AUDIO_EXTENSIONS = ['.mp3', '.m4a', '.wav', '.ogg'];

export function isAudioPath(name) {
  const lower = String(name ?? '').toLowerCase();
  return AUDIO_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

const VIDEO_EXTENSIONS = ['.mp4', '.webm', '.mov'];

export function isVideoPath(name) {
  const lower = String(name ?? '').toLowerCase();
  return VIDEO_EXTENSIONS.some((ext) => lower.endsWith(ext));
}
