/**
 * Bare host-path tokenizer for chat content.
 *
 * Splits text into text/link segments for paths under known servable roots
 * (the host vault dir, exchange dir, ~/scratchpad — the mapping itself lives
 * in markdownLinks.resolveHostPathHref, roots from lib/hostPaths). Unmappable
 * tokens stay plain text.
 *
 * Vault filenames contain spaces ("Ontologies for AI - Student Brief.pdf"),
 * so after the initial non-space token the scanner continues across single
 * spaces until the accumulated path ends in a file extension (or the run
 * clearly ends). A path that never reaches an extension is not linked —
 * that keeps prose like "a.md or b.md" from being swallowed, because a token
 * that already ends in an extension never consumes further words.
 */

import { hostPathTokenRegex } from '@/lib/hostPaths';

const TRAILING_PUNCT = /[.,;:!?…。，！？；：、]+$/;
const FILE_EXT_RE = /\.[a-z0-9]{1,5}$/i;
const MAX_EXTRA_SEGMENTS = 12;
const LINE_SUFFIX = /:\d+(?::\d+)?$/;
const EARLIER_LINE_REFERENCE = /(?:#L\d+|:\d+)(?=[\s,;|&+，；、–—-])/i;
const CLOCK_IN_FILENAME = /[\s/]\d{1,2}:\d{2}(?::\d{2})?(?=[,;，；、]?\s)/g;
const ADJACENT_PATH_SEPARATOR = /[,;|&+，；、–—-](?=file:\/\/|~\/|\/)/g;
const ROOTED_PATH_TOKEN = /(?:^|\s)(?:file:\/\/|~)?\/\S+/g;
const STOP_SEGMENTS = new Set([
  'and',
  'or',
  '&',
  'plus',
  '及',
  '和',
  '与',
  '或',
]);

function endsWithUnbalancedClose(token) {
  const closers = { ')': '(', ']': '[', '}': '{' };
  const last = token[token.length - 1];
  if (!(last in closers)) return false;
  const open = token.split(closers[last]).length - 1;
  const close = token.split(last).length - 1;
  return close > open;
}

/** Strip trailing sentence punctuation / unbalanced closers from a token. */
export function trimPathToken(token) {
  let trimmed = token.replace(TRAILING_PUNCT, '');
  while (trimmed.length > 0 && endsWithUnbalancedClose(trimmed)) {
    trimmed = trimmed.slice(0, -1).replace(TRAILING_PUNCT, '');
  }
  return trimmed;
}

/**
 * @param {string} text
 * @param {(path: string) => string | null} resolveHref mapping predicate
 * @returns {Array<{type: 'text', value: string} | {type: 'link', value: string, path: string, href: string}>}
 */
export function linkifyHostPaths(text, resolveHref, tokenRegex = hostPathTokenRegex()) {
  if (typeof text !== 'string' || text === '') return [];
  const segments = [];
  let cursor = 0;

  for (const match of text.matchAll(tokenRegex)) {
    const start = match.index;
    if (start < cursor) continue;
    const rawInitial = match[0];
    let token = trimPathToken(rawInitial);
    let rawToken = rawInitial;

    if (!FILE_EXT_RE.test(token)) {
      // Extend across single spaces while the accumulated path does not yet
      // end in a file extension (multi-word filenames).
      let caret = start + rawInitial.length;
      for (let i = 0; i < MAX_EXTRA_SEGMENTS; i += 1) {
        if (
          text[caret] !== ' ' ||
          text[caret + 1] === ' ' ||
          text[caret + 1] === undefined
        ) {
          break;
        }
        const segmentMatch = /^[^\s]+/.exec(text.slice(caret + 1));
        if (!segmentMatch) break;
        const segment = segmentMatch[0];
        if (STOP_SEGMENTS.has(segment.toLowerCase())) break;
        rawToken = `${rawToken} ${segment}`;
        token = trimPathToken(rawToken);
        caret += 1 + segment.length;
        if (FILE_EXT_RE.test(token)) break;
      }
      // Never reached an extension — treat as prose, don't link.
      if (!FILE_EXT_RE.test(token)) continue;
    }

    const href = resolveHref(token);
    if (!href) continue;

    const tokenEnd = start + rawToken.length - (rawToken.length - token.length);
    if (start > cursor) {
      segments.push({ type: 'text', value: text.slice(cursor, start) });
    }
    segments.push({ type: 'link', value: token, path: token, href });
    cursor = tokenEnd;
  }

  if (cursor < text.length) {
    segments.push({ type: 'text', value: text.slice(cursor) });
  }
  return segments;
}

/** Recognize the entire inline span while preserving its original display text. */
export function standalonePathHref(text, resolveHref) {
  const candidate = text.replace(LINE_SUFFIX, '');
  if (candidate !== text) {
    // Give adjacent references separate tokens without changing the lookup path.
    const separated = candidate.replace(ADJACENT_PATH_SEPARATOR, ' ');
    const pathTokens = separated.match(ROOTED_PATH_TOKEN);
    // A clock time in a filename may look like a line or column reference.
    const withoutTimes = candidate.replace(CLOCK_IN_FILENAME, ' ');
    if (EARLIER_LINE_REFERENCE.test(withoutTimes) || pathTokens?.length > 1) {
      return null;
    }
  }
  const segments = linkifyHostPaths(candidate, resolveHref);
  // Leave inline commands and path fragments alone. The entire span must
  // be recognized as one file path, with no surrounding text.
  return segments.length === 1 && segments[0].type === 'link'
    ? segments[0].href
    : null;
}
