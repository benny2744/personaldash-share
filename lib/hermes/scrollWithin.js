/** Scroll a node inside the nearest overflow container, never the document. */
export function scrollWithinOverflowParent(node) {
  if (!node) return;
  const doc = node.ownerDocument;
  let parent = node.parentElement;
  while (parent && parent !== doc.body && parent !== doc.documentElement) {
    const style = doc.defaultView?.getComputedStyle(parent);
    const overflow = style ? `${style.overflowY} ${style.overflow}` : '';
    if (/(auto|scroll)/.test(overflow)) {
      const delta = node.getBoundingClientRect().top - parent.getBoundingClientRect().top;
      if (delta < 0) parent.scrollTop += delta;
      else if (delta + node.offsetHeight > parent.clientHeight) {
        parent.scrollTop += delta + node.offsetHeight - parent.clientHeight;
      }
      return;
    }
    parent = parent.parentElement;
  }
}
