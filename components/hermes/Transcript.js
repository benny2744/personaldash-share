'use client';

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown } from 'lucide-react';
import { ScrollArea } from '@/components/ui/scroll-area';
import { createReplyPlaybackController } from '@/lib/hermes/voicePlayback';
import { groupTranscriptRows } from '@/lib/hermes/transcriptGrouper';
import MessageBubble from './MessageBubble';
import WorkTrace from './WorkTrace';
import StatusIndicator from './StatusIndicator';

const BOTTOM_THRESHOLD_PX = 80;

function Transcript({
  messages,
  tools,
  delegations,
  title,
  connectionState,
  displayStatus,
  statusDetail,
  error,
  opening = false,
  sessionKey = '',
}) {
  const endRef = useRef(null);
  const scrollRef = useRef(null);
  const followRef = useRef(true);
  const lastUserRowIdRef = useRef(null);
  // History loads after a session switch jump straight to the bottom instead
  // of smooth-scrolling through the whole transcript (the "scroll replay").
  const initialScrollDoneRef = useRef(false);
  const controllerRef = useRef(null);
  const [playback, setPlayback] = useState({ state: 'idle', activeId: null });
  const [hasNewBelow, setHasNewBelow] = useState(false);
  const rows = useMemo(
    () => groupTranscriptRows(messages, tools, delegations),
    [messages, tools, delegations],
  );

  useEffect(() => {
    const controller = createReplyPlaybackController();
    controllerRef.current = controller;
    const unsubscribe = controller.subscribe(setPlayback);
    return () => {
      unsubscribe();
      controller.dispose();
      controllerRef.current = null;
    };
  }, []);

  // Stop playback and resume following when the active session changes.
  useEffect(() => {
    controllerRef.current?.stop();
    followRef.current = true;
    lastUserRowIdRef.current = null;
    initialScrollDoneRef.current = false;
    setHasNewBelow(false);
  }, [sessionKey]);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const following = distanceFromBottom <= BOTTOM_THRESHOLD_PX;
    followRef.current = following;
    if (following) setHasNewBelow(false);
  }, []);

  const scrollToBottom = useCallback((behavior = 'smooth') => {
    const el = scrollRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior });
    followRef.current = true;
    setHasNewBelow(false);
  }, []);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const observer = new ResizeObserver(() => {
      if (followRef.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const handleTogglePlayback = useCallback(
    (messageId, text) => controllerRef.current?.toggle(messageId, text),
    [],
  );

  useEffect(() => {
    const lastUserRow = [...rows].reverse().find((row) => row.type === 'user');
    const isNewUserRow =
      lastUserRow && lastUserRow.id !== lastUserRowIdRef.current;
    if (lastUserRow) lastUserRowIdRef.current = lastUserRow.id;

    const streaming = rows.some(
      (row) =>
        (row.type === 'assistant' && row.message?.streaming) ||
        (row.type === 'work' && row.running),
    );

    // The first non-empty history render after a session switch (the cached
    // snapshot, or the fetched history on a cold open) snaps to the bottom;
    // smooth scrolling there would visually replay the whole conversation.
    const isInitialHistory = !initialScrollDoneRef.current && rows.length > 0;
    if (isInitialHistory) initialScrollDoneRef.current = true;

    if (isNewUserRow || followRef.current) {
      scrollToBottom(isInitialHistory || streaming ? 'auto' : 'smooth');
    } else {
      setHasNewBelow(true);
    }
  }, [rows, connectionState, scrollToBottom]);

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div data-layout="chat-session-header" className="@container flex min-h-8 shrink-0 items-center gap-2 border-b border-[var(--border)] px-2 sm:px-4">
        <h2 title={title} className="min-w-0 flex-1 truncate text-sm font-semibold text-[var(--text-primary)]">
          {title || 'Hermes Chat'}
        </h2>
        {statusDetail ? (
          <span aria-hidden="true" className="hidden max-w-[40%] truncate text-xs text-[var(--text-muted)] @min-[36rem]:block">
            {statusDetail}
          </span>
        ) : null}
        <span aria-live="polite" aria-atomic="true" className="flex min-w-0 max-w-[65%] shrink-0">
          <StatusIndicator status={displayStatus} detail={statusDetail} />
        </span>
      </div>

      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        <ScrollArea
          ref={scrollRef}
          onScroll={handleScroll}
          data-scroll-region="chat-transcript"
          className="flex-1 px-2 py-2 sm:px-5 sm:py-3"
        >
          <div className="mx-auto flex max-w-[min(72rem,100%)] flex-col gap-3">
            {rows.length === 0 ? (
              <p className="py-4 text-center text-sm text-[var(--text-secondary)]">{opening ? 'Opening chat…' : 'Ask Hermes anything'}</p>
            ) : null}

            {rows.map((row) => {
              if (row.type === 'work') {
                return (
                  <div
                    key={row.id}
                    className="flex justify-start [content-visibility:auto] [contain-intrinsic-size:auto_80px]"
                  >
                    <WorkTrace
                      summary={row.summary}
                      reasoning={row.reasoning}
                      tools={row.tools}
                      delegations={row.delegations}
                      running={row.running}
                      interrupted={row.interrupted}
                    />
                  </div>
                );
              }
              if (
                row.type === 'user' ||
                row.type === 'assistant' ||
                row.type === 'other'
              ) {
                return (
                  <div
                    key={row.id}
                    className="[content-visibility:auto] [contain-intrinsic-size:auto_120px]"
                  >
                    <MessageBubble
                      message={row.message}
                      playbackActiveId={playback.activeId}
                      playbackState={playback.state}
                      onTogglePlayback={handleTogglePlayback}
                    />
                  </div>
                );
              }
              return null;
            })}

            {error ? (
              <div className="rounded-xl border border-[var(--error)]/30 bg-[color:color-mix(in_srgb,var(--error-container)_18%,transparent)] px-3 py-2 text-sm text-[var(--on-error-container)]">
                {error}
              </div>
            ) : null}
            <div ref={endRef} />
          </div>
        </ScrollArea>

        {hasNewBelow ? (
          <button
            type="button"
            onClick={() => scrollToBottom('smooth')}
            className="absolute bottom-4 left-1/2 flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-[var(--border)] bg-[var(--surface-card)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] shadow-md transition-colors hover:bg-[var(--surface-container-low)]"
          >
            <ArrowDown size={13} />
            New messages
          </button>
        ) : null}
      </div>
    </div>
  );
}

export default memo(Transcript);
