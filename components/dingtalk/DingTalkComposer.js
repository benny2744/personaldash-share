'use client';

import { useEffect, useRef } from 'react';
import { SendHorizontal } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import ComposerGrip from '@/components/chat/ComposerGrip';

/**
 * DingTalk thread composer. Sizing matches the Hermes composer: auto-grow up
 * to a cap by default, or a manual height set by dragging the grip (persisted
 * separately per composer via panelState `dingtalkComposerHeight`).
 */
export default function DingTalkComposer({
  value,
  onChange,
  onSend,
  sending,
  disabled,
  error,
  composerHeight,
  onComposerHeightChange,
}) {
  const textareaRef = useRef(null);
  // null = auto-grow with content (CSS-capped); a number = manual height.
  const manualHeight =
    typeof composerHeight === 'number' ? composerHeight : null;

  // Auto-grow: recompute the box height from content on every draft change,
  // capped by the available space. The saved height owns the box in manual mode.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el || manualHeight != null) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [value, manualHeight]);

  return (
    <div className="chat-composer border-t border-[var(--border)] bg-[var(--surface-container-low)]/80 px-2 pt-1 backdrop-blur-xl sm:px-3">
      <ComposerGrip
        targetRef={textareaRef}
        height={manualHeight}
        onChange={onComposerHeightChange}
        onReset={() => onComposerHeightChange?.(null)}
      />
      {error ? (
        <div className="mx-auto mb-2 max-w-[min(72rem,100%)] text-xs text-[var(--error)]">
          {error}
        </div>
      ) : null}
      <div className="mx-auto flex max-w-[min(72rem,100%)] items-end gap-2">
        <Textarea
          ref={textareaRef}
          value={value}
          onChange={(event) => onChange?.(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              onSend?.();
            }
          }}
          placeholder={
            disabled ? 'Select a conversation to reply' : 'Message DingTalk…'
          }
          aria-label="Message DingTalk"
          title="Enter to send, Shift+Enter for a new line"
          disabled={disabled || sending}
          rows={1}
          className="chat-draft chat-plain min-h-9 min-w-0 flex-1 resize-none overflow-y-auto px-2 py-2 text-base sm:text-sm"
          data-manual-height={manualHeight != null ? '' : undefined}
          style={manualHeight != null ? { height: manualHeight } : undefined}
        />
        <Button
          size="icon"
          onClick={() => onSend?.()}
          disabled={disabled || sending || !value.trim()}
          aria-label="Send"
          title="Send"
        >
          <SendHorizontal size={16} />
        </Button>
      </div>
    </div>
  );
}
