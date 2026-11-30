'use client';

import { useState } from 'react';
import { Copy } from 'lucide-react';
import { joinHostPath } from '@/lib/hostPaths';

export default function CopyPathButton({ root, entry }) {
  const [status, setStatus] = useState('');
  const fullPath = joinHostPath(root, entry.path);
  if (!fullPath) return null;
  async function copy() {
    try {
      await navigator.clipboard.writeText(fullPath);
      setStatus('Copied');
      setTimeout(() => setStatus(''), 2500);
    } catch {
      setStatus('Select the path to copy:');
    }
  }
  return (
    <span className="relative inline-flex items-center">
      <button type="button" onClick={copy} aria-label={`Copy full path for ${entry.name}`} title="Copy full path" className="rounded p-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-container-low)]">
        <Copy size={14} />
      </button>
      {status && <span role="status" className="absolute right-0 top-full z-20 w-64 rounded bg-[var(--surface-card)] p-2 text-left shadow-lg">{status}{status !== 'Copied' && <input readOnly autoFocus onFocus={(event) => event.target.select()} value={fullPath} aria-label="Full path" className="w-full text-[var(--text-primary)]" />}</span>}
    </span>
  );
}
