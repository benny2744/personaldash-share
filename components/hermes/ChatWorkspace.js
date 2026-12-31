'use client';

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useSearchParams } from 'next/navigation';
import {
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { NavigationButtons } from '@/components/layout/Header';
import { TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  DEFAULT_PANEL_STATE,
  loadPanelState,
  savePanelState,
} from '@/lib/hermes/panelState';
import DingTalkClient from '@/components/dingtalk/DingTalkClient';
import Composer from './Composer';
import PromptDialogs from './PromptDialogs';
import ModelSwitchDialog from './ModelSwitchDialog';
import SessionSidebar from './SessionSidebar';
import Transcript from './Transcript';
import WorkspacePanel from './WorkspacePanel';
import { selectDisplayStatus, formatChatTitle, createTitleOwner } from '@/lib/hermes/displayStatus';
import { useHermesTaskStatus } from '@/hooks/useHermesTaskStatus';
import { nativeActivityStatus } from '@/lib/hermes/nativeActivity';
import { sessionTaskStatus } from '@/lib/hermes/taskStatusProjection';

const EMPTY = [];
const PHONE_QUERY = '(max-width: 767px)';
function subscribePhone(onChange) {
  const media = window.matchMedia(PHONE_QUERY);
  media.addEventListener('change', onChange);
  return () => media.removeEventListener('change', onChange);
}
const phoneSnapshot = () => window.matchMedia(PHONE_QUERY).matches;
const serverPhoneSnapshot = () => false;

export default function ChatWorkspace({ chat, isOnline, statusPartitions = [], labMode = false }) {
  const isPhone = useSyncExternalStore(subscribePhone, phoneSnapshot, serverPhoneSnapshot);
  const selectedId = chat.selectedSessionId;
  const searchParams = useSearchParams();
  const initialChatMode = searchParams.get('chatMode');
  const initialDingTalkConversationId = searchParams.get('c');

  const [panels, setPanels] = useState(DEFAULT_PANEL_STATE);
  const [hydrated, setHydrated] = useState(false);
  const [mobileSessionsOpen, setMobileSessionsOpen] = useState(false);
  const [mobileWorkspaceOpen, setMobileWorkspaceOpen] = useState(false);
  const frameRef = useRef(null);
  const [frameWidth, setFrameWidth] = useState(0);
  useLayoutEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    const observer = new ResizeObserver(([entry]) =>
      setFrameWidth(entry.contentRect.width),
    );
    observer.observe(frame);
    return () => observer.disconnect();
  }, [panels.chatMode, hydrated]);

  useEffect(() => {
    const loaded = loadPanelState();
    if (
      initialChatMode === 'dingtalk' ||
      initialChatMode === 'hermes'
    ) {
      loaded.chatMode = initialChatMode;
    }
    setPanels(loaded);
    setHydrated(true);
  }, [initialChatMode]);

  useEffect(() => {
    // The chat hook owns the profile; this state holds the value from page load.
    if (hydrated) savePanelState({ ...panels, hermesProfile: loadPanelState().hermesProfile });
  }, [panels, hydrated]);

  // Composer height setters: a number pins the box (panelState clamps +
  // persists), null returns it to auto-grow. Stable so the composers' drag
  // handlers can call them freely.
  const handleComposerHeightChange = useCallback((height) => {
    setPanels((current) => ({ ...current, composerHeight: height }));
  }, []);
  const handleDingTalkComposerHeightChange = useCallback((height) => {
    setPanels((current) => ({ ...current, dingtalkComposerHeight: height }));
  }, []);

  const centerMinWidth = 420;
  const dividerWidth = 4;
  const canDockSessions =
    hydrated &&
    frameWidth >= centerMinWidth + panels.sessionsWidth + dividerWidth;
  const showSessions = canDockSessions && panels.sessionsOpen;
  const canDockWorkspace =
    hydrated &&
    frameWidth >=
      centerMinWidth +
        panels.workspaceWidth +
        dividerWidth +
        (showSessions ? panels.sessionsWidth + dividerWidth : 0);
  const showWorkspace = canDockWorkspace && panels.workspaceOpen;
  const chatMode = panels.chatMode || 'hermes';
  const profileLabel = chat.profiles.find(row => chat.profile ? !row.isDefault && row.name === chat.profile : row.isDefault)?.displayName || chat.profile || 'Default';
  const statusPartition = statusPartitions.find((item) => item.uiProfile === (chat.profile || ''));
  const activeSessionKey = chat.state.storedSessionId || chat.state.liveSessionId;
  const rowId = chat.selectedSessionId || chat.state.storedSessionId;
  const selectedRow = rowId ? chat.sessions.find(row => (row.id || row.session_id) === rowId || row.stored_session_id === rowId) : null;
  const retryRow = chat.sessions.find(row => (row.id || row.session_id) === chat.selectionRetry || row.stored_session_id === chat.selectionRetry);
  const preview = chat.historyPreview;
  const previewTitle = preview?.profile === chat.profile && preview?.storedSessionId === chat.selectedSessionId ? preview.title : '';
  const openingTitle = selectedRow?.title || selectedRow?.preview || previewTitle || 'Opening chat…';
  const preBind = Boolean(chat.state.switching && chat.selectedSessionId);
  const shown = preBind && !preview ? { messages: EMPTY, tools: EMPTY, delegations: EMPTY } : chat.state;
  const taskStatus = useHermesTaskStatus(statusPartition, chat.state.taskStatusFences);
  // Live roster evidence for the opened session (subagent/background counts).
  const nativeRow = chat.nativeActivity?.[activeSessionKey] ||
    chat.nativeActivity?.[chat.state.liveSessionId] || null;
  const displayStatus = selectDisplayStatus(
    chat.state,
    sessionTaskStatus(taskStatus, activeSessionKey),
    nativeActivityStatus(nativeRow),
  );
  const titleOwner = useRef(null);
  useEffect(() => {
    if (!hydrated || chatMode !== 'hermes') return;
    const owner = createTitleOwner(document);
    titleOwner.current = owner;
    return () => { owner.restore(); titleOwner.current = null; };
  }, [hydrated, chatMode]);
  useEffect(() => {
    titleOwner.current?.update(formatChatTitle(preBind ? 'Opening' : displayStatus.label, preBind ? openingTitle : chat.state.title));
  }, [hydrated, chatMode, displayStatus.label, chat.state.title, preBind, openingTitle]);

  const setChatMode = (chatMode) =>
    setPanels((current) => ({ ...current, chatMode }));

  const toolbar = (
    <header
      aria-label="Chat controls"
      data-layout="chat-toolbar"
      data-hermes-toolbar={chatMode === 'hermes' ? '' : undefined}
      className="flex shrink-0 flex-wrap items-center gap-x-1 border-b border-[var(--border)] bg-[var(--surface-container-low)] px-1 sm:px-2"
    >
      <NavigationButtons compact />
      <TabsList data-chat-mode-tabs className={`${chatMode === 'hermes' ? 'h-[39px] md:h-9' : 'h-9'} shrink-0 rounded-none bg-transparent p-0`}>
        <TabsTrigger className={`${chatMode === 'hermes' ? 'h-[39px] md:h-8' : 'h-8'} px-1.5 sm:px-3`} active={chatMode === 'hermes'} aria-pressed={chatMode === 'hermes'} onClick={() => setChatMode('hermes')}>
          Hermes
        </TabsTrigger>
        <TabsTrigger className={`${chatMode === 'hermes' ? 'h-[39px] md:h-8' : 'h-8'} px-1.5 sm:px-3`} active={chatMode === 'dingtalk'} aria-pressed={chatMode === 'dingtalk'} onClick={() => setChatMode('dingtalk')}>
          DingTalk
        </TabsTrigger>
      </TabsList>
      {chatMode === 'hermes' ? (
        <div className="flex shrink-0 items-center">
          <Button
            size="sm"
            variant="ghost"
            className="h-[39px] shrink-0 gap-1 px-2 sm:px-3 md:h-9"
            aria-label="Sessions"
            title="Sessions"
            onClick={() => {
              if (!canDockSessions) {
                setMobileSessionsOpen(true);
              } else {
                setPanels((current) => ({
                  ...current,
                  sessionsOpen: !current.sessionsOpen,
                }));
              }
            }}
          >
            {showSessions ? (
              <PanelLeftClose size={16} />
            ) : (
              <PanelLeftOpen size={16} />
            )}
            <span className="hidden sm:inline">Sessions</span>
          </Button>
          <Button
            size="sm"
            variant="ghost"
            className="h-[39px] shrink-0 gap-1 px-2 sm:px-3 md:h-9"
            aria-label="Workspace"
            title="Workspace"
            onClick={() => {
              if (!canDockWorkspace) {
                setMobileWorkspaceOpen(true);
              } else {
                setPanels((current) => ({
                  ...current,
                  workspaceOpen: !current.workspaceOpen,
                }));
              }
            }}
          >
            {showWorkspace ? (
              <PanelRightClose size={16} />
            ) : (
              <PanelRightOpen size={16} />
            )}
            <span className="hidden sm:inline">Workspace</span>
          </Button>
        </div>
      ) : null}
      {labMode ? (
        <span className="ml-auto shrink-0 px-1 text-xs font-semibold text-[var(--primary)]" title="Synthetic data">LAB</span>
      ) : null}
    </header>
  );


  if (hydrated && chatMode === 'dingtalk') {
    return (
      <div
        ref={frameRef}
        data-layout="chat-frame"
        className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-[var(--background)]"
      >
        {toolbar}
        <DingTalkClient
          sidebarWidth={panels.sessionsWidth}
          initialActiveId={initialDingTalkConversationId}
          composerHeight={panels.dingtalkComposerHeight}
          onComposerHeightChange={handleDingTalkComposerHeightChange}
        />
      </div>
    );
  }

  return (
    <div
      ref={frameRef}
      data-layout="chat-frame"
      className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-[var(--background)]"
    >
      {!isPhone ? toolbar : null}

      <div className="flex min-h-0 flex-1 overflow-hidden">
        {showSessions ? (
          <>
            <SessionSidebar chat={chat} taskStatus={taskStatus}
              activeId={selectedId || chat.state.storedSessionId || chat.state.liveSessionId}
              activeLiveId={preBind ? null : chat.state.liveSessionId} currentStatus={preBind ? null : displayStatus}
              className="shrink-0" style={{ width: panels.sessionsWidth }} />
            <div
              className="w-1 shrink-0 cursor-col-resize bg-transparent hover:bg-[var(--accent-muted)]"
              onMouseDown={(event) => {
                event.preventDefault();
                const startX = event.clientX;
                const startWidth = panels.sessionsWidth;
                function onMove(moveEvent) {
                  const next = startWidth + (moveEvent.clientX - startX);
                  setPanels((current) => ({
                    ...current,
                    sessionsWidth: Math.min(
                      420,
                      frameWidth -
                        centerMinWidth -
                        dividerWidth -
                        (showWorkspace
                          ? panels.workspaceWidth + dividerWidth
                          : 0),
                      Math.max(200, next),
                    ),
                  }));
                }
                function onUp() {
                  window.removeEventListener('mousemove', onMove);
                  window.removeEventListener('mouseup', onUp);
                }
                window.addEventListener('mousemove', onMove);
                window.addEventListener('mouseup', onUp);
              }}
            />
          </>
        ) : null}

        <div
          className="flex min-h-0 min-w-0 flex-1 flex-col"
          style={{
            minWidth:
              showSessions || showWorkspace ? centerMinWidth : undefined,
          }}
        >
          {chat.bootstrapError ? (
            <div className="border-b border-[var(--error)]/30 bg-[color:color-mix(in_srgb,var(--error-container)_18%,transparent)] px-4 py-3 text-sm text-[var(--on-error-container)]">
              {chat.bootstrapError}
            </div>
          ) : null}
          {chat.selectionRetry ? <div role="status" className="border-b px-4 py-2 text-sm">Could not open {retryRow?.title || retryRow?.preview || 'this chat'}. <button type="button" className="underline" onClick={() => { void chat.resumeSession(chat.selectionRetry).catch(() => {}); }}>Retry</button></div> : null}
          <Transcript
            messages={shown.messages}
            tools={shown.tools}
            delegations={shown.delegations}
            readOnly={Boolean(preview)}
            onRewind={chat.rewindMessage}
            rewinding={chat.rewinding}
            // Editing and regenerating need a gateway the operator has checked, and wait until it is idle.
            canRewind={chat.canRewrite && isOnline && chat.state.connectionState === 'open' && Boolean(chat.state.liveSessionId) &&
              !chat.state.running && !chat.state.switching && !chat.sessionSwitching && !chat.sendBlocked &&
              !chat.scopeDenied && !chat.restoringChat && !chat.reasoningChanging && !chat.busySubmitting}
            title={preBind ? openingTitle : chat.state.title || preview?.title || selectedRow?.title}
            loading={Boolean(chat.selectedSessionId || chat.sessionSwitching || chat.state.switching || (!chat.bootstrapError && !chat.state.error && ['idle', 'connecting'].includes(chat.state.connectionState)))}
            connectionState={chat.state.connectionState}
            displayStatus={displayStatus}
            statusDetail={displayStatus.detail}
            profileLabel={profileLabel}
            error={chat.state.error}
            sessionKey={`${chat.profile}:${chat.viewKey}`}
          />
          {chat.modelConfirmation ? (
            <ModelSwitchDialog confirmation={chat.modelConfirmation} onDecision={chat.respondToModelSwitch} />
          ) : null}
          <PromptDialogs
            approval={chat.state.approval}
            clarify={chat.state.clarify}
            sudo={chat.state.sudo}
            secret={chat.state.secret}
            onApproval={chat.respondApproval}
            onClarify={chat.respondClarify}
            onSecret={chat.respondSecret}
          />
          <div data-profile-above-toolbar className="shrink-0 px-4 pt-1 text-xs text-[var(--text-secondary)]" aria-label="Current profile">
            {profileLabel}
          </div>
          {isPhone ? toolbar : null}
          <div className="relative shrink-0">
          <Composer
            key={chat.attachmentOwner}
            switching={chat.state.switching || chat.sessionSwitching}
            attachmentOwner={chat.attachmentOwner}
            attachmentIsCurrent={chat.attachmentIsCurrent}
            attachmentStillOwned={chat.attachmentStillOwned}
            onFilesDetached={chat.noteDetachedFiles}
            value={chat.draft}
            onChange={chat.updateDraft}
            onSend={chat.sendMessage}
            onQueue={chat.queueMessage}
            onSteer={chat.steerMessage}
            busySubmitting={chat.busySubmitting}
            onStop={chat.stop}
            running={chat.state.running}
            disabled={
              (Boolean(chat.bootstrapError) && !chat.sendBlocked) || chat.scopeDenied || Boolean(chat.state.switching) || chat.restoringChat || chat.rewinding || chat.sessionSwitching || chat.reasoningChanging
            }
            sendDisabled={chat.sendBlocked}
            offline={!isOnline}
            chatState={chat.state}
            displayStatus={displayStatus}
            commandNotice={chat.commandNotice}
            commandCatalog={chat.commandCatalog}
            models={chat.models}
            currentModel={chat.currentModel}
            currentProvider={chat.currentProvider}
            currentTier={chat.currentTier}
            pendingModel={
              // Live session: the picker must reflect session.info truth — a
              // pre-session pick that survived a resume never overrides it.
              chat.state.liveSessionId || chat.state.storedSessionId
                ? null
                : chat.pendingModel
            }
            modelsLoading={chat.modelsLoading}
            modelSwitching={chat.modelSwitching}
            modelQueued={chat.modelQueued}
            modelNotice={chat.modelNotice}
            onSwitchModel={chat.switchModel}
            draftReasoning={chat.draftReasoning}
            onReasoningChange={chat.setReasoning}
            reasoningChanging={chat.reasoningChanging}
            reasoningError={chat.reasoningError}
            composerHeight={panels.composerHeight}
            onComposerHeightChange={handleComposerHeightChange}
          />
          </div>
        </div>

        {showWorkspace ? (
          <>
            <div
              className="w-1 shrink-0 cursor-col-resize bg-transparent hover:bg-[var(--accent-muted)]"
              onMouseDown={(event) => {
                event.preventDefault();
                const startX = event.clientX;
                const startWidth = panels.workspaceWidth;
                function onMove(moveEvent) {
                  const next = startWidth - (moveEvent.clientX - startX);
                  setPanels((current) => ({
                    ...current,
                    workspaceWidth: Math.min(
                      520,
                      frameWidth -
                        centerMinWidth -
                        dividerWidth -
                        (showSessions
                          ? panels.sessionsWidth + dividerWidth
                          : 0),
                      Math.max(220, next),
                    ),
                  }));
                }
                function onUp() {
                  window.removeEventListener('mousemove', onMove);
                  window.removeEventListener('mouseup', onUp);
                }
                window.addEventListener('mousemove', onMove);
                window.addEventListener('mouseup', onUp);
              }}
            />
            <WorkspacePanel
              className="shrink-0"
              style={{ width: panels.workspaceWidth }}
              tab={panels.workspaceTab}
              onTabChange={(workspaceTab) =>
                setPanels((current) => ({ ...current, workspaceTab }))
              }
              activity={chat.state.activity}
              statusText={chat.state.statusText}
              artifacts={chat.state.artifacts}
              todos={chat.state.todos}
              runtime={chat.runtime}
              usage={chat.state.usage}
              usageBaseline={chat.state.usageBaseline}
              coldStats={chat.state.coldStats}
              usageReceivedAt={chat.state.usageReceivedAt}
              usageFresh={chat.state.usageFresh}
              connectionState={chat.state.connectionState}
              running={chat.state.running}
              statsOpen={panels.statsOpen}
              onStatsToggle={() =>
                setPanels((current) => ({
                  ...current,
                  statsOpen: !current.statsOpen,
                }))
              }
            />
          </>
        ) : null}
      </div>

      {mobileSessionsOpen ? (
        <div className="fixed inset-0 z-[60]">
          <button
            type="button"
            className="absolute inset-0 bg-black/40"
            aria-label="Close sessions"
            onClick={() => setMobileSessionsOpen(false)}
          />
          <div className="absolute inset-y-0 left-0 w-[min(320px,90vw)] bg-[var(--surface-card)] shadow-xl">
            <SessionSidebar chat={chat} taskStatus={taskStatus}
              activeId={selectedId || chat.state.storedSessionId || chat.state.liveSessionId}
              activeLiveId={preBind ? null : chat.state.liveSessionId} currentStatus={preBind ? null : displayStatus}
              className="h-full" onSelected={() => setMobileSessionsOpen(false)} />
          </div>
        </div>
      ) : null}

      {mobileWorkspaceOpen ? (
        <div className="fixed inset-0 z-[60]">
          <button
            type="button"
            className="absolute inset-0 bg-black/40"
            aria-label="Close workspace"
            onClick={() => setMobileWorkspaceOpen(false)}
          />
          <div className="absolute inset-y-0 right-0 w-[min(360px,92vw)] bg-[var(--surface-card)] shadow-xl">
            <WorkspacePanel
              className="h-full"
              tab={panels.workspaceTab}
              onTabChange={(workspaceTab) =>
                setPanels((current) => ({ ...current, workspaceTab }))
              }
              activity={chat.state.activity}
              statusText={chat.state.statusText}
              artifacts={chat.state.artifacts}
              todos={chat.state.todos}
              runtime={chat.runtime}
              usage={chat.state.usage}
              usageBaseline={chat.state.usageBaseline}
              coldStats={chat.state.coldStats}
              usageReceivedAt={chat.state.usageReceivedAt}
              usageFresh={chat.state.usageFresh}
              connectionState={chat.state.connectionState}
              running={chat.state.running}
              statsOpen={panels.statsOpen}
              onStatsToggle={() =>
                setPanels((current) => ({
                  ...current,
                  statsOpen: !current.statsOpen,
                }))
              }
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}
