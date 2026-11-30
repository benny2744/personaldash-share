'use client';

import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';

export default function ExchangeRelocateDialog({ entry, mode, onClose, onDone, onAmbiguous }) {
  const [name, setName] = useState(entry.name);
  const [dir, setDir] = useState(entry.path.split('/').slice(0, -1).join('/'));
  const [folders, setFolders] = useState([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const input = useRef(null);
  const dialog = useRef(null);
  const moveFocus = useRef(null);
  useEffect(() => {
    const element = dialog.current;
    const previous = document.activeElement;
    element.showModal();
    if (mode === 'rename' && input.current) {
      input.current.focus();
      const dot = entry.type === 'file' ? entry.name.lastIndexOf('.') : -1;
      input.current.setSelectionRange(0, dot > 0 ? dot : entry.name.length);
    } else moveFocus.current?.focus();
    return () => { element.close(); if (previous?.isConnected) previous.focus(); };
  }, [entry, mode]);
  useEffect(() => {
    if (mode !== 'move') return undefined;
    let active = true;
    setFolders([]);
    fetch(`/api/exchange/list?path=${encodeURIComponent(dir)}`).then(async (res) => {
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Cannot load folders');
      if (active) setFolders((data.entries || []).filter((e) => e.type === 'directory' && e.path !== entry.path && !e.path.startsWith(`${entry.path}/`)));
    }).catch((err) => { if (active) setError(err.message); });
    return () => { active = false; };
  }, [dir, entry.path, mode]);
  async function submit(event) {
    event.preventDefault(); setError(''); setBusy(true);
    let response;
    try {
      response = await fetch('/api/exchange/relocate', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(mode === 'rename' ? { sourcePath: entry.path, newName: name } : { sourcePath: entry.path, destinationDirectory: dir }) });
    } catch {
      onAmbiguous(); return;
    }
    try {
      const data = await response.json();
      if (!response.ok) {
        if (response.status >= 500) { onAmbiguous(); return; }
        throw new Error(data.error || 'Relocation failed');
      }
      onDone(data.path, mode === 'move' ? dir : null);
    } catch (err) {
      if (response.ok || response.status >= 500) onAmbiguous();
      else setError(err.message);
    } finally { setBusy(false); }
  }
  return <dialog ref={dialog} onCancel={(event) => { event.preventDefault(); if (!busy) onClose(); }} className="fixed inset-0 z-[70] m-auto w-[calc(100%-2rem)] max-w-md bg-transparent p-0 backdrop:bg-black/30" aria-label={mode === 'rename' ? 'Rename' : 'Move to'}>
    <form onSubmit={submit} className="w-full max-w-md rounded-xl bg-[var(--surface-card)] p-4 shadow-2xl">
      <h2 className="font-semibold">{mode === 'rename' ? 'Rename' : 'Move'} {entry.name}</h2>
      {mode === 'rename' ? <label className="mt-3 block text-sm">New name<input ref={input} value={name} onChange={(e) => setName(e.target.value)} className="mt-1 block w-full rounded border bg-transparent p-2" /></label> : <div className="mt-3 text-sm">
        <p>Destination: <span className="font-mono">/{dir}</span></p>
        <div className="my-2 flex gap-2"><Button ref={moveFocus} type="button" size="sm" variant="ghost" onClick={() => { setError(''); setDir('inbox'); }}>Inbox</Button><Button type="button" size="sm" variant="ghost" onClick={() => { setError(''); setDir('outputs'); }}>Outputs</Button>{dir.includes('/') && <Button type="button" size="sm" variant="ghost" onClick={() => { setError(''); setDir(dir.split('/').slice(0, -1).join('/')); }}>Up</Button>}</div>
        <ul className="max-h-48 overflow-auto">{folders.map((folder) => <li key={folder.path}><button type="button" className="block w-full rounded p-2 text-left hover:bg-[var(--bg-hover)]" onClick={() => { setError(''); setDir(folder.path); }}>📁 {folder.name}</button></li>)}</ul>
      </div>}
      {error && <p role="alert" className="mt-2 text-sm text-red-600">{error}</p>}
      <div className="mt-4 flex justify-end gap-2"><Button type="button" variant="ghost" disabled={busy} onClick={onClose}>Cancel</Button><Button type="submit" disabled={busy}>{busy ? 'Working…' : mode === 'rename' ? 'Rename' : 'Move here'}</Button></div>
    </form>
  </dialog>;
}
