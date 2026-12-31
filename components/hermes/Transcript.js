'use client';

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown } from 'lucide-react';
import { ScrollArea } from '@/components/ui/scroll-area';
import useStickToBottom, { KeepReadingPosition } from '@/hooks/useStickToBottom';
import { createReplyPlaybackController } from '@/lib/hermes/voicePlayback';
import { groupTranscriptRows } from '@/lib/hermes/transcriptGrouper';
import { rewindActions } from '@/lib/hermes/rewind';
import MessageBubble from './MessageBubble';
import MessageEditor from './MessageEditor';
import WorkTrace from './WorkTrace';
import StatusIndicator from './StatusIndicator';

export function TranscriptHeader({ title, displayStatus, statusDetail, profileLabel }) {
  return (
      <div data-layout="chat-session-header" className="@container flex min-h-8 shrink-0 items-center gap-2 border-b border-[var(--border)] px-2 sm:px-4">
        <h2 title={title} className="min-w-0 flex-1 truncate text-sm font-semibold text-[var(--text-primary)]">
          {title || 'Hermes Chat'}
        </h2>
        {profileLabel ? <span data-compact-profile aria-label="Current profile" title={profileLabel} className="hidden max-w-[30%] shrink truncate text-xs text-[var(--text-secondary)]">{profileLabel}</span> : null}
        {statusDetail ? (
          <span aria-hidden="true" className="hidden max-w-[40%] truncate text-xs text-[var(--text-muted)] @min-[36rem]:block">
            {statusDetail}
          </span>
        ) : null}
        <span aria-live="polite" aria-atomic="true" className="flex min-w-0 max-w-[65%] shrink-0">
          <StatusIndicator status={displayStatus} detail={statusDetail} />
        </span>
      </div>
  );
}

function Transcript({
  messages,
  tools,
  delegations,
  title,
  connectionState,
  displayStatus,
  statusDetail,
  profileLabel,
  error,
  sessionKey = '',
  loading = false,
  readOnly = false,
  onRewind,
  canRewind = false,
  rewinding = false,
}) {
  const controllerRef = useRef(null);
  const [playback, setPlayback] = useState({ state: 'idle', activeId: null });
  const [hasNewBelow, setHasNewBelow] = useState(false);
  const scroll = useStickToBottom({ onFollow: () => setHasNewBelow(false) });
  // The edit is tied to the stored row, so it survives a reload of the chat.
  // Both belong to one chat, so another chat never shows them.
  const [edit, setEditing] = useState(null);
  const [failed, setFailed] = useState(null);
  const editing = edit?.sessionKey === sessionKey ? edit : null;
  const regenerateError = failed?.sessionKey === sessionKey ? failed.text : '';
  const offered = canRewind && !readOnly && !rewinding && Boolean(onRewind);
  const actions = useMemo(() => rewindActions(messages), [messages]);
  const rewindRef = useRef(onRewind);
  useEffect(() => { rewindRef.current = onRewind; }, [onRewind]);

  const startEdit = useCallback(message => {
    setFailed(null);
    setEditing({ sessionKey, rowId: message.row_id, text: message.content, error: '' });
  }, [sessionKey]);
  const regenerateRowId = actions.regenerate?.rowId;
  const regenerate = useCallback(async () => {
    setFailed(null);
    try {
      await rewindRef.current?.(regenerateRowId);
    } catch (failure) {
      setFailed({ sessionKey, text: failure?.message || 'Could not regenerate this answer.' });
    }
  }, [regenerateRowId, sessionKey]);

  async function sendEdit() {
    const { rowId, text } = editing;
    setEditing(current => ({ ...current, error: '' }));
    try {
      if (await rewindRef.current?.(rowId, text)) setEditing(current => (current?.rowId === rowId ? null : current));
    } catch (failure) {
      setEditing(current => (current?.rowId === rowId ? { ...current, error: failure?.message || 'Could not send this edit.' } : current));
    }
  }
  const rows = useMemo(() => groupTranscriptRows(messages, tools, delegations), [messages, tools, delegations]);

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

  // Stop playback when the chat on screen changes.
  useEffect(() => { controllerRef.current?.stop(); }, [sessionKey]);

  const handleTogglePlayback = useCallback(
    (messageId, text) => controllerRef.current?.toggle(messageId, text),
    [],
  );

  const jumpToBottom = useCallback(() => {
    scroll.scrollToBottom('smooth');
    setHasNewBelow(false);
  }, [scroll]);

  // Sending a message always shows it, wherever the reader had scrolled to.
  const sentRow = readOnly ? undefined : rows.findLast(row => row.type === 'user')?.message;
  const sentKey = sentRow?.local ? sentRow.id : undefined;
  const sentRef = useRef(undefined);
  useLayoutEffect(() => {
    if (!sentKey || sentKey === sentRef.current) return;
    sentRef.current = sentKey;
    scroll.scrollToBottom();
    setHasNewBelow(false);
  }, [sentKey, scroll]);

  // Offer the button only when something arrives at the end while the reader is above it.
  const tail = rows.at(-1);
  const tailSignature = tail
    ? [tail.id, tail.message?.content?.length, tail.reasoning?.length, tail.tools?.length].join(':')
    : '';
  const tailRef = useRef({ sessionKey, signature: tailSignature });
  useLayoutEffect(() => {
    const previous = tailRef.current;
    tailRef.current = { sessionKey, signature: tailSignature };
    if (previous.sessionKey !== sessionKey) setHasNewBelow(false);
    else if (previous.signature !== tailSignature && !scroll.followRef.current) setHasNewBelow(true);
  }, [sessionKey, tailSignature, scroll]);

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <TranscriptHeader title={title} displayStatus={displayStatus} statusDetail={statusDetail} profileLabel={profileLabel} />
      {readOnly ? <p role="status" className="px-4 py-1 text-xs text-[var(--text-secondary)]">Saved history · checking for updates</p> : null}

      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        <ScrollArea
          ref={scroll.scrollRef}
          onScroll={scroll.onScroll}
          data-scroll-region="chat-transcript"
          className="min-h-0 flex-1 px-2 py-2 sm:px-5 sm:py-3"
        >
          <KeepReadingPosition scroll={scroll} sessionKey={sessionKey}>
            <div ref={scroll.contentRef} className="mx-auto flex max-w-[min(72rem,100%)] flex-col gap-3">
              {rows.length === 0 ? (
                <p className="py-4 text-center text-sm text-[var(--text-secondary)]">{loading ? 'Opening chat…' : 'Ask Hermes anything'}</p>
              ) : null}

              {rows.map((row) => {
                if (row.type === 'work') {
                  return (
                    <div
                      key={row.id}
                      data-row-key={row.id}
                      data-transcript-row=""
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
                  const target = row.type === 'user' && editing && row.message.row_id === editing.rowId
                    ? actions.edit.get(row.message.id) : null;
                  return (
                    <div
                      key={row.id}
                      data-row-key={row.id}
                      data-transcript-row=""
                      className="[content-visibility:auto] [contain-intrinsic-size:auto_120px]"
                    >
                      {target ? (
                        <MessageEditor
                          text={editing.text}
                          later={target.later}
                          error={editing.error}
                          sending={rewinding}
                          disabled={!offered}
                          onChange={text => setEditing(current => ({ ...current, text, error: '' }))}
                          onSend={sendEdit}
                          onCancel={() => setEditing(null)}
                          onReveal={scroll.reveal}
                        />
                      ) : (
                        <MessageBubble
                          message={row.message}
                          playbackActiveId={playback.activeId}
                          playbackState={playback.state}
                          onTogglePlayback={readOnly ? undefined : handleTogglePlayback}
                          onEdit={offered && actions.edit.has(row.message.id) ? startEdit : undefined}
                          onRegenerate={offered && actions.regenerate?.answerId === row.message.id ? regenerate : undefined}
                        />
                      )}
                      {regenerateError && actions.regenerate?.answerId === row.message.id ? (
                        <p role="alert" className="mt-1 text-xs text-[var(--on-error-container)]">{regenerateError}</p>
                      ) : null}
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
            </div>
          </KeepReadingPosition>
        </ScrollArea>

        {hasNewBelow ? (
          <button
            type="button"
            onClick={jumpToBottom}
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
