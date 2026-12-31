'use client';

import { Component, useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { nextFollow, readPosition } from '@/lib/hermes/stickToBottom';

/**
 * Keeps a transcript pinned to its end until the reader scrolls up, and keeps a
 * scrolled-up reader on the same row when the rows around it are replaced.
 *
 * Every automatic move is instant: a smooth scroll over rows that are still
 * being measured stops short of the end.
 */
export default function useStickToBottom({ onFollow } = {}) {
  const scrollRef = useRef(null);
  const contentRef = useRef(null);
  const followRef = useRef(true);
  const lastRef = useRef({ top: 0, distance: 0 });
  const observerRef = useRef(null);
  const onFollowRef = useRef(onFollow);
  useEffect(() => { onFollowRef.current = onFollow; }, [onFollow]);

  const sync = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const position = readPosition(el);
    followRef.current = nextFollow(followRef.current, position, lastRef.current);
    lastRef.current = position;
  }, []);

  const onScroll = useCallback(() => {
    sync();
    if (followRef.current) onFollowRef.current?.();
  }, [sync]);

  const pin = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    followRef.current = true;
    el.scrollTop = el.scrollHeight;
    lastRef.current = readPosition(el);
  }, []);

  const scrollToBottom = useCallback((behavior = 'auto') => {
    const el = scrollRef.current;
    if (!el) return;
    if (behavior === 'auto') { pin(); return; }
    followRef.current = true;
    el.scrollTo({ top: el.scrollHeight, behavior });
    onFollowRef.current?.();
  }, [pin]);

  // Brings a row on screen by scrolling the transcript only, never the page.
  const reveal = useCallback(node => {
    const el = scrollRef.current;
    if (!el || !node) return;
    const view = el.getBoundingClientRect();
    const rect = node.getBoundingClientRect();
    if (rect.bottom > view.bottom) el.scrollTop += rect.bottom - view.bottom;
    else if (rect.top < view.top) el.scrollTop -= view.top - rect.top;
  }, []);

  // Runs before React changes the DOM: note where the reader is.
  const capture = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return null;
    // A scroll the browser has not delivered yet still counts.
    sync();
    if (followRef.current) return null;
    const { top, bottom } = el.getBoundingClientRect();
    const anchors = [];
    for (const row of el.querySelectorAll('[data-row-key]')) {
      const rect = row.getBoundingClientRect();
      if (rect.bottom <= top) continue;
      if (rect.top >= bottom) break;
      anchors.push({ key: row.dataset.rowKey, offset: rect.top - top });
    }
    return anchors;
  }, [sync]);

  // The observer only reports a size that differs from the last one it saw, so a
  // new transcript as tall as the old one would go unnoticed while its rows take
  // their real height. Observing again reports once, after the next layout.
  const measureAgain = useCallback(() => {
    const observer = observerRef.current;
    const content = contentRef.current;
    if (!observer || !content) return;
    observer.unobserve(content);
    observer.observe(content);
  }, []);

  // Runs after the DOM changed, before paint.
  const restore = useCallback((anchors, reset) => {
    const el = scrollRef.current;
    if (!el) return;
    if (reset || followRef.current) { pin(); measureAgain(); return; }
    const top = () => el.getBoundingClientRect().top;
    for (const { key, offset } of anchors || []) {
      const row = el.querySelector(`[data-row-key="${CSS.escape(key)}"]`);
      if (!row) continue;
      // Zero when the browser's own scroll anchoring already compensated.
      const moved = row.getBoundingClientRect().top - top() - offset;
      if (Math.abs(moved) >= 1) el.scrollTop += moved;
      break;
    }
    lastRef.current = readPosition(el);
  }, [pin, measureAgain]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return undefined;
    pin();
    // The view changes with the keyboard and composer; the content changes as
    // rows are measured, images load and work traces open.
    const observer = new ResizeObserver(() => {
      if (followRef.current) pin();
      else lastRef.current = readPosition(el);
    });
    observer.observe(el);
    if (contentRef.current) observer.observe(contentRef.current);
    observerRef.current = observer;
    return () => {
      observer.disconnect();
      observerRef.current = null;
    };
  }, [pin]);

  return useMemo(() => ({ scrollRef, contentRef, followRef, onScroll, scrollToBottom, reveal, capture, restore }),
    [onScroll, scrollToBottom, reveal, capture, restore]);
}

// Function components cannot read the DOM between render and commit.
export class KeepReadingPosition extends Component {
  getSnapshotBeforeUpdate() {
    return this.props.scroll.capture();
  }

  componentDidUpdate(previous, state, anchors) {
    this.props.scroll.restore(anchors, previous.sessionKey !== this.props.sessionKey);
  }

  render() {
    return this.props.children;
  }
}
