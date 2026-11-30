/**
 * rehype plugin: linkify servable host paths in chat-rendered markdown.
 *
 * Walks hast text nodes (skipping content inside links, code, and pre) and
 * replaces tokens that resolveHostPathHref can map with <a> elements.
 * A standalone inline code path may end in a line or line-and-column suffix.
 */

import { standalonePathHref } from './linkifyPaths.js';
import { resolveHostPathHref, splitLinkifiedHostPaths } from './markdownLinks.js';

const PROTECTED_TAGS = new Set(['a', 'code', 'pre', 'script', 'style']);

function linkNode(child, href) {
  return {
    type: 'element',
    tagName: 'a',
    properties: { href },
    children: [child],
  };
}

function inlinePathHref(node) {
  if (node.tagName !== 'code' || node.children?.length !== 1) return null;
  const [text] = node.children;
  if (text.type !== 'text') return null;
  return standalonePathHref(text.value, resolveHostPathHref);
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
          next.push(linkNode({ type: 'text', value: segment.path }, segment.href));
        } else {
          next.push({ type: 'text', value: segment.value });
        }
      }
    } else {
      const href = protectedHere ? null : inlinePathHref(child);
      if (href) {
        next.push(linkNode(child, href));
      } else {
        walk(child, protectedHere);
        next.push(child);
      }
    }
  }
  node.children = next;
}

export default function rehypeLinkifyHostPaths() {
  return (tree) => {
    walk(tree, false);
  };
}
