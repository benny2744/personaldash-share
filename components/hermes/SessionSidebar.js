'use client';

import { useMemo, useRef, useState } from 'react';
import { ChevronRight, MoreHorizontal, Pin, Plus, Search, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ScrollArea } from '@/components/ui/scroll-area';
import { useHermesSessions, useProfileSectionRefresh } from '@/hooks/useHermesSessions';
import StatusIndicator from './StatusIndicator';
import { groupSessions } from '@/lib/hermes/sessionOrder';
import { epochToMs } from '@/lib/hermes/time';
import { cn } from '@/lib/utils';
import { displaySessionId, sessionTaskStatus } from '@/lib/hermes/taskStatusProjection';
import { mergeNativeActivity, nativeActivityStatus } from '@/lib/hermes/nativeActivity';

function sessionTitle(session) {
  return (
    session.title ||
    session.preview ||
    session.id ||
    'Untitled session'
  );
}

function formatWhen(value) {
  // Dashboard session rows carry epoch SECONDS (float); new Date(number)
  // expects milliseconds — normalize or every date renders as Jan 1970.
  const ms = epochToMs(value);
  if (!ms) return '';
  try {
    return new Date(ms).toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

function SessionList({
  sessions,
  loading,
  error,
  activeId,
  activeLiveId,
  currentStatus,
  nativeActivity,
  taskStatus,
  query,
  onQueryChange,
  onSearch,
  onNew,
  onSelect,
  onRename,
  onDelete,
  pinnedIds,
  onTogglePin,
  searching,
  headerToggle,
  className,
  style,
}) {
  const [searchOpen, setSearchOpen] = useState(false);
  const searchButtonRef = useRef(null);
  const closeSearch = () => {
    onQueryChange?.('');
    onSearch?.('');
    setSearchOpen(false);
    searchButtonRef.current?.focus();
  };
  const groups = useMemo(() => groupSessions(sessions.map(session => {
    const id = session.id || session.session_id;
    const active = Boolean(activeId && (activeId === id || activeId === session.stored_session_id));
    return { id, session, active, status: mergeNativeActivity(active ? currentStatus : null, nativeActivityStatus(nativeActivity?.[id] || (active && nativeActivity?.[activeLiveId]))) };
  }), { pinnedIds, searching }), [sessions, pinnedIds, searching, activeId, activeLiveId, currentStatus, nativeActivity]);
  const orderedSessions = groups.flatMap(group => group.rows);
  const taskOwner = (task) => task.historical ? task.session_id : displaySessionId(taskStatus, task.session_id);
  const activeTaskSessions = new Set((taskStatus?.tasks || [])
    .filter((task) => ['running', 'queued', 'unknown'].includes(task.state)).map(taskOwner));
  const recentTaskSessions = [...new Set((taskStatus?.tasks || []).map(taskOwner))]
    .filter((id) => !activeTaskSessions.has(id)).slice(0, 10);
  const trackedSessionIds = [...activeTaskSessions, ...recentTaskSessions];
  return (
    <aside
      style={style}
      className={cn(
        'flex h-full min-h-0 min-w-0 flex-col border-r border-[var(--border)] bg-[var(--bg-secondary)]',
        className,
      )}
    >
      <div className="flex min-w-0 items-center gap-1 border-b border-[var(--border)] p-2 text-[var(--accent)]">
        {headerToggle}
        <Button ref={searchButtonRef} size="icon" variant="ghost" className="shrink-0" aria-label="Search sessions" aria-expanded={searchOpen} onClick={() => {
          if (searchOpen) closeSearch();
          else setSearchOpen(true);
        }}>
          <Search size={16} />
        </Button>
        <Button
          size="icon"
          className="shrink-0"
          onClick={onNew}
          aria-label="New chat"
          title="New chat"
        >
          <Plus size={18} />
        </Button>
      </div>
      {searchOpen ? <div className="flex gap-2 border-b border-[var(--border)] p-3">
        <div className="relative flex-1">
          <Search
            size={14}
            className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--text-muted)]"
          />
          <Input
            autoFocus
            value={query}
            onChange={(event) => onQueryChange?.(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') onSearch?.(query);
              if (event.key === 'Escape') { event.stopPropagation(); closeSearch(); }
            }}
            placeholder="Search sessions"
            className="pl-8"
          />
        </div>
        <Button size="sm" variant="secondary" onClick={() => onSearch?.(query)}>
          Go
        </Button>
      </div> : null}
      <ScrollArea className="relative flex-1">
        {loading ? <div role="status" className="pointer-events-none sticky top-0 z-10 h-0 text-right text-xs text-[var(--text-muted)]"><span className="bg-[var(--surface-container-low)] px-2">Loading sessions…</span></div> : null}
        {taskStatus && taskStatus.status !== 'fresh' && !trackedSessionIds.length ? <div className="p-3 text-xs text-[var(--text-muted)]">Task status: {taskStatus.status} · incomplete coverage</div> : null}
        {trackedSessionIds.length ? (
          <details className="border-b border-[var(--border)] text-xs text-[var(--text-muted)]">
            <summary className="cursor-pointer px-3 py-2">
              Tracked activity ({trackedSessionIds.length}) · {taskStatus.status}
            </summary>
            <div className="max-h-64 overflow-y-auto px-3 pb-3">
              {taskStatus.coverage ? 'Local tracked scope · certification is per session' : 'Incomplete coverage; these are last-known task records, not a list of confirmed running jobs.'}
              {taskStatus.truncated ? <div>Showing a limited task inventory</div> : null}
              {trackedSessionIds.map((id) => (
                <div key={id} className="block w-full py-1 text-left">
                  <span className="block truncate">{id}</span>
                  <StatusIndicator status={sessionTaskStatus(taskStatus, id)} />
                </div>
              ))}
            </div>
          </details>
        ) : null}
        <ul className="space-y-1 p-2">
          {error ? (
            <li className="px-3 py-2 text-xs text-[var(--error)]">{error}</li>
          ) : null}
          {!loading && !error && orderedSessions.length === 0 ? (
            <li className="px-3 py-2 text-xs text-[var(--text-muted)]">
              No sessions yet
            </li>
          ) : null}
          {groups.map(group => <li key={group.label}><div className="px-3 pt-3 text-xs font-medium text-[var(--text-muted)]">{group.label}</div><ul>{group.rows.map(({ session, id, active }) => {
            const pinned = !searching && pinnedIds?.includes(id);
            return (
              <li key={id}>
                <div
                  className={cn(
                    'group flex min-h-[3.25rem] items-start gap-1 rounded-lg px-2 py-2.5 transition',
                    active
                      ? 'bg-[var(--surface-container-high)] text-[var(--accent)]'
                      : 'hover:bg-[var(--surface-container-high)]',
                  )}
                >
                  <button
                    type="button"
                    className="min-w-0 flex-1 text-left"
                    onClick={() => { Promise.resolve().then(() => onSelect?.(id)).catch(() => {}); }}
                  >
                    <div className="flex min-w-0 items-start gap-2">
                      <span className="mt-1.5 shrink-0"><StatusIndicator compact status={mergeNativeActivity(active ? currentStatus : null, nativeActivityStatus(nativeActivity?.[id] || (active && nativeActivity?.[activeLiveId])))} /></span>
                      <span className="line-clamp-2 min-w-0 break-words text-sm font-medium leading-snug">{sessionTitle(session)}</span>
                    </div>
                    <div className="mt-1 flex items-center gap-2 text-[11px] text-[var(--text-muted)]">
                      <span>{formatWhen(session.last_active || session.started_at)}</span>
                      {pinned ? (
                        <Pin size={11} className="shrink-0 fill-current text-[var(--accent)]" />
                      ) : null}
                    </div>
                  </button>
                  <div className="flex shrink-0 self-start opacity-0 transition group-hover:opacity-100 focus-within:opacity-100">
                    <Button
                      size="icon"
                      variant="ghost"
                      className={cn('h-8 w-8', pinned && 'text-[var(--accent)]')}
                      title={pinned ? 'Unpin' : 'Pin'}
                      onClick={() => onTogglePin?.(id)}
                    >
                      <Pin size={14} className={pinned ? 'fill-current' : undefined} />
                    </Button>
                    <Button
                      size="icon"
                      variant="ghost"
                      className="h-8 w-8"
                      title="Rename"
                      onClick={() => {
                        const next = window.prompt(
                          'Rename session',
                          sessionTitle(session),
                        );
                        if (next != null && next.trim()) onRename?.(id, next.trim());
                      }}
                    >
                      <MoreHorizontal size={14} />
                    </Button>
                    <Button
                      size="icon"
                      variant="ghost"
                      className="h-8 w-8 text-[var(--error)]"
                      title="Delete"
                      onClick={() => {
                        if (window.confirm('Delete this session?')) {
                          onDelete?.(id);
                        }
                      }}
                    >
                      <Trash2 size={14} />
                    </Button>
                  </div>
                </div>
              </li>
            );
          })}</ul></li>)}
        </ul>
      </ScrollArea>
    </aside>
  );
}

const neverPrefetch = () => false;

function ProfileSection({ chat, owner, label, activeId, activeLiveId, currentStatus, taskStatus, onSelected }) {
  const api = useHermesSessions({ runtime: chat.sidebarRuntime(owner), cacheStore: chat.sidebarCacheStore, profile: owner, canPrefetch: neverPrefetch, onSessionDeleted: chat.onSessionDeleted, getDeletionGeneration: chat.getDeletionGeneration });
  const active = chat.profile === owner;
  const [expanded, setExpanded] = useState(true);
  useProfileSectionRefresh(active, api);
  const list = active ? chat : api;
  const header = <button type="button" aria-expanded={expanded} onClick={() => setExpanded(value => !value)} title={label} className="flex min-h-9 min-w-0 flex-1 items-center gap-2 px-1 text-left text-base font-bold text-[var(--accent)]"><ChevronRight size={14} className={cn('shrink-0', expanded && 'rotate-90')} /><span className="truncate">{label}</span></button>;
  return <section aria-label={label} className={cn('flex min-h-0 flex-col', expanded && 'flex-1')}>
    <div className={cn('flex min-h-0 flex-1 flex-col', !expanded && 'hidden')}><SessionList key={String(active)} headerToggle={header} sessions={list.sessions} loading={list.sessionsLoading} error={list.sessionsError}
      activeId={active ? activeId : null} activeLiveId={active ? activeLiveId : null} currentStatus={active ? currentStatus : null}
      nativeActivity={active ? chat.nativeActivity : null} taskStatus={active ? taskStatus : null}
      query={list.query} onQueryChange={list.setQuery} onSearch={list.refreshSessions}
      onNew={() => { chat.selectProfile(owner, null, true); onSelected?.(); }}
      onSelect={id => { chat.selectProfile(owner, id); onSelected?.(); }}
      onRename={active ? chat.renameSession : api.renameSession} onDelete={active ? chat.removeSession : api.removeSession}
      pinnedIds={list.pinnedIds} onTogglePin={list.togglePin} searching={list.searching} /></div>
    {!expanded && <div className="flex items-center border-b border-[var(--border)] p-2">{header}</div>}
  </section>;
}

export default function SessionSidebar({ chat, activeId, activeLiveId, currentStatus, taskStatus, onSelected, className, style }) {
  const seen = new Set();
  const defaultName = chat.profiles.find(row => row.isDefault)?.name;
  const rows = (chat.profiles.length ? chat.profiles : [{ name: chat.profile || 'Default', isDefault: !chat.profile }]).filter(row => {
    const owner = row.isDefault ? '' : row.name;
    if ((!row.isDefault && owner === defaultName) || seen.has(owner)) return false;
    seen.add(owner); return true;
  });
  return <aside style={style} className={cn('flex h-full min-w-0 flex-col overflow-hidden border-r border-[var(--border)] bg-[var(--bg-secondary)]', className)}>
    {rows.map(row => <ProfileSection key={row.isDefault ? '' : row.name} chat={chat} owner={row.isDefault ? '' : row.name} label={row.displayName || row.name || 'Default'} activeId={activeId} activeLiveId={activeLiveId} currentStatus={currentStatus} taskStatus={taskStatus} onSelected={onSelected} />)}
  </aside>;
}
