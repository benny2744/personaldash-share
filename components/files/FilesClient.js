'use client';

import React, { useEffect, useState } from 'react';
import { FolderOpen, FolderTree, Search } from 'lucide-react';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import ExchangeBrowser from '@/components/files/ExchangeBrowser';
import FilePreviewDrawer from '@/components/files/FilePreviewDrawer';
import VaultBrowser from '@/components/files/VaultBrowser';
import VaultSearchBrowser from '@/components/files/VaultSearchBrowser';
import NotePreviewDrawer from '@/components/files/NotePreviewDrawer';
import HermesPlanPreviewDrawer from '@/components/files/HermesPlanPreviewDrawer';
import { isMarkdownPath } from '@/lib/hermes/filePreview';
import { createNativeFileAdapters, nativeFilesConfig } from '@/lib/hermes/nativeFileLinks';

const TAB_VALUES = new Set(['exchange', 'browse', 'search']);
// 'vault' is the legacy ?tab= value, which pointed at search.
const TAB_ALIASES = { vault: 'search' };

/**
 * Unified file surface: exchange dir (upload/download materials + Hermes
 * outputs), the vault explorer table, and semantic vault search with note
 * previews. `?preview=<vault path>` deep-links straight into a note preview
 * drawer (chat messages link here from lib/hermes/markdownLinks.js).
 * `?exchange=<relative path>` opens the same kind of drawer for an exchange
 * file, including markdown the agent saved under exchange/outputs.
 */
function safeExchangePath(value) {
  if (!value || value.startsWith('/') || value.includes('\\')) return false;
  return value.split('/').every((part) => part && part !== '..' && !part.startsWith('.'));
}

export default function FilesClient({ labMode = false, hostRoots = {} }) {
  const [tab, setTab] = useState('exchange');
  const [previewPath, setPreviewPath] = useState(null);
  const [exchangePath, setExchangePath] = useState(null);
  const [hermesPath, setHermesPath] = useState(null);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const requested = TAB_ALIASES[params.get('tab')] || params.get('tab');
    if (TAB_VALUES.has(requested)) setTab(requested);
    const preview = params.get('preview');
    if (preview) {
      setPreviewPath(preview);
      if (!TAB_VALUES.has(requested)) setTab('browse');
    }
    const exchange = params.get('exchange');
    if (safeExchangePath(exchange)) {
      setExchangePath(exchange);
      if (!TAB_VALUES.has(requested)) setTab('exchange');
    }
    const hermes = params.get('hermes');
    const adapter = createNativeFileAdapters(nativeFilesConfig(labMode));
    if (adapter.resolveFileLink(hermes, '/hermes')?.kind === 'hermes-plan') {
      setHermesPath(hermes);
    }
  }, [labMode]);

  const closePreview = () => {
    setPreviewPath(null);
    // Drop ?preview from the URL so refresh doesn't reopen the drawer.
    const url = new URL(window.location.href);
    url.searchParams.delete('preview');
    window.history.replaceState(null, '', url);
  };

  const closeExchange = () => {
    setExchangePath(null);
    const url = new URL(window.location.href);
    url.searchParams.delete('exchange');
    window.history.replaceState(null, '', url);
  };

  const closeHermes = () => {
    setHermesPath(null);
    const url = new URL(window.location.href);
    url.searchParams.delete('hermes');
    window.history.replaceState(null, '', url);
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="page-header">
        <h1>Files</h1>
        <p className="subtitle">
          Upload materials for AI workflows, browse the vault, and search it by
          meaning
        </p>
      </div>

      <Tabs className="flex flex-col">
        <TabsList className="shrink-0 self-start">
          <TabsTrigger
            active={tab === 'exchange'}
            onClick={() => setTab('exchange')}
          >
            <span className="flex items-center gap-1.5">
              <FolderOpen size={13} />
              Exchange
            </span>
          </TabsTrigger>
          <TabsTrigger
            active={tab === 'browse'}
            onClick={() => setTab('browse')}
          >
            <span className="flex items-center gap-1.5">
              <FolderTree size={13} />
              Vault Browse
            </span>
          </TabsTrigger>
          <TabsTrigger
            active={tab === 'search'}
            onClick={() => setTab('search')}
          >
            <span className="flex items-center gap-1.5">
              <Search size={13} />
              Vault Search
            </span>
          </TabsTrigger>
        </TabsList>
        <div className="flex min-h-0 flex-col pt-4">
          {tab === 'exchange' && <ExchangeBrowser hostRoot={hostRoots.exchange} labMode={labMode} />}
          {tab === 'browse' && <VaultBrowser hostRoot={hostRoots.vault} />}
          {tab === 'search' && <VaultSearchBrowser />}
        </div>
      </Tabs>

      {previewPath &&
        (isMarkdownPath(previewPath) ? (
          <NotePreviewDrawer filepath={previewPath} onClose={closePreview} />
        ) : (
          // Chat links previewable non-note vault files (PDF, images, text,
          // media) here; the generic drawer serves them from the vault.
          <FilePreviewDrawer
            file={{ path: previewPath, name: previewPath.split('/').pop() }}
            downloadBase="/api/vault/download"
            subtitlePrefix="vault/"
            onClose={closePreview}
          />
        ))}
      {exchangePath && (
        <FilePreviewDrawer
          file={{ path: exchangePath, name: exchangePath.split('/').pop() }}
          onClose={closeExchange}
        />
      )}
      {hermesPath && <HermesPlanPreviewDrawer path={hermesPath} onClose={closeHermes} />}
    </div>
  );
}
