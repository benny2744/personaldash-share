/**
 * Decides whether the transcript should keep following its newest content.
 *
 * Only an upward scroll by the reader stops following. Content growing below,
 * rows being measured for the first time and the keyboard resizing the view all
 * change the distance from the bottom without the reader having moved.
 */
export const BOTTOM_THRESHOLD_PX = 80;

// Clamped so a rubber-band overscroll past either end does not read as a scroll.
export function readPosition({ scrollTop, scrollHeight, clientHeight }) {
  const max = Math.max(0, scrollHeight - clientHeight);
  const top = Math.min(max, Math.max(0, scrollTop));
  return { top, distance: max - top };
}

export function nextFollow(follow, position, last) {
  // Moving up and ending further from the bottom. A view that shrinks under a
  // pinned reader also lowers `top`, but leaves the distance unchanged.
  if (position.top < last.top - 1 && position.distance > last.distance + 1) return false;
  if (position.distance <= BOTTOM_THRESHOLD_PX) return true;
  return follow;
}
