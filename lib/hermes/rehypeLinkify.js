/**
 * rehype plugin: linkify bare servable host paths in chat-rendered markdown.
 *
 * Walks hast text nodes (skipping content inside links, code, and pre) and
 * replaces tokens that resolveHostPathHref can map with <a> elements. The
 * mapping + tokenizer live in markdownLinks.js / linkifyPaths.js.
 */

import { splitLinkifiedHostPaths } from './markdownLinks.js';

const PROTECTED_TAGS = new Set(['a', 'code', 'pre', 'script', 'style']);

function linkNode(path, href) {
  return {
    type: 'element',
    tagName: 'a',
    properties: { href },
    children: [{ type: 'text', value: path }],
  };
}

function walk(node, insideProtected) {
  if (!node || typeof node !== 'object') return;
  if (node.type !== 'root' && node.type !== 'element') return;
  const protectedHere =
    insideProtected || (node.tagName && PROTECTED_TAGS.has(node.tagName));
  const next = [];
  for (const child of node.children || []) {
    if (child.type === 'text' && !protectedHere) {
      for (const segment of splitLinkifiedHostPaths(child.value)) {
        if (segment.type === 'link') {
          next.push(linkNode(segment.path, segment.href));
        } else {
          next.push({ type: 'text', value: segment.value });
        }
      }
    } else {
      walk(child, protectedHere);
      next.push(child);
    }
  }
  node.children = next;
}

export default function rehypeLinkifyHostPaths() {
  return (tree) => {
    walk(tree, false);
  };
}
