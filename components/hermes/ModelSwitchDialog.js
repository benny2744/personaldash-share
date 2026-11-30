'use client';

import { useEffect, useId, useRef } from 'react';
import { Button } from '@/components/ui/button';

export default function ModelSwitchDialog({ confirmation, onDecision }) {
  const dialog = useRef(null);
  const keep = useRef(null);
  const title = useId();
  const body = useId();

  useEffect(() => {
    const node = dialog.current;
    if (!node.open) node.showModal();
    keep.current?.focus();
    return () => node.close();
  }, []);

  return (
    <dialog
      ref={dialog}
      aria-labelledby={title}
      aria-describedby={body}
      onCancel={event => {
        event.preventDefault();
        onDecision(false);
      }}
      className="m-auto max-h-[85dvh] w-[min(32rem,calc(100%_-_2rem))] overflow-auto rounded-xl border border-[var(--border)] bg-[var(--surface-card)] p-5 text-[var(--text-primary)] shadow-xl backdrop:bg-black/50"
    >
      <h2 id={title} className="break-all text-base font-semibold">Switch to {confirmation.model}?</h2>
      <p id={body} className="mt-3 whitespace-pre-wrap break-words text-sm text-[var(--text-secondary)]">
        {confirmation.message}
      </p>
      <div className="mt-5 flex flex-wrap justify-end gap-2">
        <Button ref={keep} variant="secondary" onClick={() => onDecision(false)}>Keep current model</Button>
        <Button onClick={() => onDecision(true)}>Switch model</Button>
      </div>
    </dialog>
  );
}
