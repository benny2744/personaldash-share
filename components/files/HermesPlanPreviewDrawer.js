'use client';

import { useEffect, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Download, Loader2 } from 'lucide-react';
import PreviewDrawerShell from '@/components/files/PreviewDrawerShell';
import { hermesFetch } from '@/lib/hermes/api';

/** The host endpoint enforces the plans root independently of this UI. */
export default function HermesPlanPreviewDrawer({ path, onClose }) {
  const [state, setState] = useState({ loading: true });
  const name = path.split('/').pop();

  useEffect(() => {
    const controller = new AbortController();
    setState({ loading: true });
    (async () => {
      try {
        const params = new URLSearchParams({ path });
        const result = await hermesFetch(`/api/workdash/plan-file?${params}`, {
          signal: controller.signal,
          cache: 'no-store',
        });
        if (typeof result?.data_base64 !== 'string') throw new Error('Invalid plan response');
        const binary = atob(result.data_base64);
        const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
        const text = new TextDecoder('utf-8').decode(bytes);
        if (!controller.signal.aborted) setState({ loading: false, text, bytes });
      } catch (error) {
        if (!controller.signal.aborted) setState({ loading: false, error: error.message });
      }
    })();
    return () => controller.abort();
  }, [path]);

  function download() {
    if (!state.bytes) return;
    const url = URL.createObjectURL(new Blob([state.bytes], { type: 'application/octet-stream' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return (
    <PreviewDrawerShell
      title={name}
      subtitle={path}
      onClose={onClose}
      actions={state.bytes && (
        <button type="button" onClick={download} aria-label="Download file" title="Download file"
          className="inline-flex h-9 w-9 items-center justify-center rounded-lg text-[var(--text-secondary)] hover:bg-[var(--surface-container-high)]">
          <Download size={18} />
        </button>
      )}
      content={state.loading ? (
        <div className="flex h-64 items-center justify-center"><Loader2 className="animate-spin" size={20} /> Loading plan...</div>
      ) : state.error ? (
        <p className="rounded-lg bg-[var(--error-container)]/20 p-4 text-sm">{state.error}</p>
      ) : /\.md$/i.test(name) ? (
        <div className="markdown-preview prose prose-sm max-w-none break-words">
          <ReactMarkdown remarkPlugins={[remarkGfm]} skipHtml components={{ img: () => null }}>{state.text}</ReactMarkdown>
        </div>
      ) : (
        <pre className="whitespace-pre-wrap break-words font-mono text-xs">{state.text}</pre>
      )}
    />
  );
}
