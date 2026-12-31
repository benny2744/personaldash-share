'use client';

import { memo, useEffect, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  Check,
  Copy,
  File,
  FileSpreadsheet,
  FileText,
  Image,
  Loader2,
  Pencil,
  Presentation,
  RotateCcw,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  canSpeakReply,
  playbackButtonLabel,
  playbackButtonState,
} from '@/lib/hermes/voicePlayback';
import { vaultViewerHref } from '@/lib/hermes/markdownLinks';
import { cn } from '@/lib/utils';

function attachmentIcon(file) {
  const name = String(file?.name || '').toLowerCase();
  const type = String(file?.type || '');
  if (type.startsWith('image/')) return Image;
  if (/\.(xls|xlsx|ods|csv)$/.test(name)) return FileSpreadsheet;
  if (/\.(ppt|pptx|odp)$/.test(name)) return Presentation;
  if (
    type === 'application/pdf' ||
    /\.(pdf|doc|docx|odt|rtf|txt|md|html?)$/.test(name)
  ) {
    return FileText;
  }
  return File;
}

function useClipboardCopy() {
  const [copyState, setCopyState] = useState('idle');
  const timer = useRef(null);

  useEffect(() => () => clearTimeout(timer.current), []);

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      setCopyState('copied');
    } catch {
      setCopyState('error');
    }
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopyState('idle'), 1500);
  }

  return { copyState, copyText };
}

function CodeBlock({ children }) {
  const snippet = useRef(null);
  const { copyState, copyText } = useClipboardCopy();
  const copied = copyState === 'copied';

  function copyCode() {
    // ReactMarkdown adds one newline to the rendered block. Keep all the
    // parsed code's own whitespace, including any trailing blank lines.
    return copyText(snippet.current.textContent.replace(/\n$/, ''));
  }

  return (
    <div className="my-3 min-w-0 max-w-full rounded bg-[var(--surface-container-low)]">
      <div className="flex justify-end px-2 pt-1">
        <Button variant="ghost" size="sm" onClick={copyCode}>
          {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
          {copied ? 'Copied' : 'Copy code'}
        </Button>
      </div>
      <pre
        ref={snippet}
        className="!my-0 max-w-full whitespace-pre-wrap [overflow-wrap:anywhere] [&_code]:[white-space:inherit] [&_code]:[overflow-wrap:inherit]"
      >
        {children}
      </pre>
      <span role="status" className={copyState === 'error' ? 'block px-2 pb-2 text-xs text-[var(--on-error-container)]' : 'sr-only'}>
        {copyState === 'error' ? 'Could not copy code. Select the snippet to copy it manually.' : copied ? 'Code copied' : ''}
      </span>
    </div>
  );
}

const markdownComponents = {
  table({ node, ...props }) {
    return (
      <div className="max-w-full overflow-x-auto" tabIndex={0} role="region" aria-label="Scrollable table">
        <table className="w-max border-collapse" {...props} />
      </div>
    );
  },
  th({ node, children, ...props }) {
    return <th className="border border-[var(--border)] px-2 py-1" {...props}><div className="max-w-[24rem] [overflow-wrap:anywhere]">{children}</div></th>;
  },
  td({ node, children, ...props }) {
    return <td className="border border-[var(--border)] px-2 py-1" {...props}><div className="max-w-[24rem] [overflow-wrap:anywhere]">{children}</div></td>;
  },
  pre: CodeBlock,
  a({ href, children, title }) {
    // Every chat link opens a new tab — external sites, dashboard pages, file
    // previews, downloads, Scratchpad — so the transcript stays in place.
    return (
      <a
        href={vaultViewerHref(href)}
        title={title}
        target="_blank"
        rel="noopener noreferrer"
      >
        {children}
      </a>
    );
  },
};


// Memoized: message object references are stable across tail-merges and
// reconcile re-dispatches, so unchanged bubbles skip the ReactMarkdown tree.
function MessageBubble({
  message,
  playbackActiveId = null,
  playbackState = 'idle',
  onTogglePlayback,
  onEdit,
  onRegenerate,
}) {
  const isUser = message.role === 'user';
  const isAssistant = message.role === 'assistant';
  const [localError, setLocalError] = useState('');
  const { copyState, copyText } = useClipboardCopy();
  const speakable = canSpeakReply(message);

  const buttonState = playbackButtonState(
    playbackState,
    playbackActiveId,
    message.id,
  );
  const label = playbackButtonLabel(buttonState);

  async function handleSpeakClick() {
    if (!speakable || !onTogglePlayback) return;
    setLocalError('');
    try {
      await onTogglePlayback(message.id, message.content || '');
    } catch (error) {
      setLocalError(error?.message || 'Speech failed');
    }
  }

  if (message.role === 'tool') {
    // History tool rows are folded into WorkTrace; keep a silent fallback.
    return null;
  }

  return (
    <div
      className={cn(
        'flex w-full flex-col',
        isUser ? 'items-end' : 'items-start',
      )}
    >
      <div
        className={cn(
          'max-w-[min(1000px,92%)] rounded-2xl px-4 py-3 text-sm shadow-sm',
          isUser
            ? 'bg-[var(--primary)] text-white'
            : 'bg-[var(--surface-card)] text-[var(--text-primary)] border border-[var(--border)]',
        )}
      >
        <div className="mb-1 flex items-center gap-2">
          <span className="text-[11px] font-semibold uppercase tracking-wider opacity-70">
            {isUser
              ? 'You'
              : message.role === 'assistant'
                ? 'Hermes'
                : message.role}
          </span>
          {message.streaming && (
            <Badge
              variant="secondary"
              className="bg-white/20 text-[10px] text-inherit"
            >
              streaming
            </Badge>
          )}
          {message.interrupted && (
            <Badge variant="destructive" className="text-[10px]">
              interrupted
            </Badge>
          )}
          {speakable ? (
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="ml-auto h-7 w-7 shrink-0"
              onClick={handleSpeakClick}
              aria-label={label}
              title={label}
            >
              {buttonState === 'synthesizing' ? (
                <Loader2 size={14} className="animate-spin" />
              ) : buttonState === 'playing' ? (
                <VolumeX size={14} />
              ) : (
                <Volume2 size={14} />
              )}
            </Button>
          ) : null}
        </div>

        {isUser ? (
          <div className="chat-plain text-lg whitespace-pre-wrap [overflow-wrap:anywhere]">
            {message.content}
          </div>
        ) : (
          <div className="chat-markdown text-lg chat-prose max-w-none [overflow-wrap:anywhere] prose-pre:bg-[var(--surface-container-low)] prose-pre:text-[var(--text-primary)]">
            <ReactMarkdown
              remarkPlugins={[remarkGfm]}
              components={markdownComponents}
            >
              {message.content || (message.streaming ? '…' : '')}
            </ReactMarkdown>
          </div>
        )}

        {(buttonState === 'error' || localError) && speakable ? (
          <p className="mt-2 text-xs text-[var(--on-error-container)]">
            {localError || 'Could not play speech. Tap the speaker to retry.'}
          </p>
        ) : null}

        {Array.isArray(message.attachments) &&
        message.attachments.length > 0 ? (
          <div className="mt-2 flex flex-wrap gap-2">
            {message.attachments.map((file) => {
              const Icon = attachmentIcon(file);
              return (
                <Badge key={`${file.name}-${file.size}`} variant="secondary" className="max-w-full min-w-0 whitespace-normal">
                  <Icon size={12} className="mr-1 shrink-0" />
                  <span className="min-w-0 [overflow-wrap:anywhere]">{file.name || 'attachment'}</span>
                </Badge>
              );
            })}
          </div>
        ) : null}
      </div>

      {isAssistant && message.content && !message.streaming ? (
        <div className="mt-1 flex items-center gap-1">
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="h-7 w-7 text-[var(--text-muted)]"
            onClick={() => copyText(message.content || '')}
            aria-label="Copy message"
            title={
              copyState === 'copied'
                ? 'Copied'
                : copyState === 'error'
                  ? 'Copy failed'
                  : 'Copy message'
            }
          >
            {copyState === 'copied' ? <Check size={14} /> : <Copy size={14} />}
          </Button>
          {onRegenerate ? (
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="h-7 w-7 text-[var(--text-muted)]"
              onClick={() => onRegenerate(message)}
              aria-label="Regenerate answer"
              title="Regenerate answer"
            >
              <RotateCcw size={14} />
            </Button>
          ) : null}
          {copyState === 'error' ? (
            <span className="text-xs text-[var(--on-error-container)]">
              Copy failed — clipboard unavailable
            </span>
          ) : null}
        </div>
      ) : null}

      {isUser && onEdit ? (
        <div className="mt-1 flex items-center gap-1">
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="h-7 w-7 text-[var(--text-muted)]"
            onClick={() => onEdit(message)}
            aria-label="Edit message"
            title="Edit message"
          >
            <Pencil size={14} />
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export default memo(MessageBubble);
