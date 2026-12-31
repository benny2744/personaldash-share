'use client';

import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';

// Edits one of your earlier messages in place. The composer's draft is untouched.
export default function MessageEditor({ text, later = 0, disabled = false, sending = false, error = '', onChange, onSend, onCancel, onReveal }) {
  const [confirming, setConfirming] = useState(false);
  const blocked = disabled || sending || !text.trim();
  const formRef = useRef(null);
  // Keep the buttons on screen as the editor opens and as the warning appears.
  useEffect(() => { onReveal?.(formRef.current); }, [confirming, error, onReveal]);

  function send() {
    if (blocked) return;
    // Dropping later exchanges needs a second, explicit tap.
    if (later > 0 && !confirming) setConfirming(true);
    else onSend();
  }

  return (
    <form
      ref={formRef}
      className="ml-auto flex w-full max-w-[min(1000px,92%)] flex-col gap-2 rounded-2xl border border-[var(--primary)] bg-[var(--surface-card)] p-3"
      onSubmit={event => { event.preventDefault(); send(); }}
    >
      <textarea
        autoFocus
        aria-label="Edit message"
        value={text}
        disabled={sending}
        rows={Math.min(12, Math.max(3, text.split('\n').length))}
        onChange={event => { setConfirming(false); onChange(event.target.value); }}
        onKeyDown={event => {
          if (event.key === 'Escape' && !sending) onCancel();
          if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); send(); }
        }}
        className="w-full resize-y rounded-lg border border-[var(--border)] bg-[var(--surface-container-low)] px-3 py-2 text-base text-[var(--text-primary)]"
      />
      {confirming ? (
        <p role="alert" className="text-sm text-[var(--on-error-container)]">
          This removes {later === 1 ? 'the 1 later exchange' : `the ${later} later exchanges`} after this message.
          Files and actions Hermes already completed are not undone.
        </p>
      ) : null}
      {error ? <p role="alert" className="text-sm text-[var(--on-error-container)]">{error}</p> : null}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" disabled={sending} onClick={onCancel}>Cancel</Button>
        <Button type="submit" size="sm" disabled={blocked}>
          {sending ? 'Sending…' : confirming ? 'Remove and send' : 'Send'}
        </Button>
      </div>
    </form>
  );
}
