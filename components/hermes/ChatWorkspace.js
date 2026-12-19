'use client';

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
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
import RecoveryPanel from './RecoveryPanel';
import WorkspacePanel from './WorkspacePanel';
import { selectDisplayStatus, formatChatTitle, createTitleOwner } from '@/lib/hermes/displayStatus';
import { useHermesTaskStatus } from '@/hooks/useHermesTaskStatus';
import { nativeActivityStatus } from '@/lib/hermes/nativeActivity';
import { sessionTaskStatus } from '@/lib/hermes/taskStatusProjection';

export default function ChatWorkspace({ chat, isOnline, statusPartitions = [], labMode = false }) {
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
    if (hydrated) savePanelState(panels);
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
  const statusPartition = statusPartitions.find((item) => item.uiProfile === (chat.profile || ''));
  const activeSessionKey = chat.state.storedSessionId || chat.state.liveSessionId;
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
    titleOwner.current?.update(formatChatTitle(displayStatus.label, chat.state.title));
  }, [hydrated, chatMode, displayStatus.label, chat.state.title]);

  const setChatMode = (chatMode) =>
    setPanels((current) => ({ ...current, chatMode }));

  const toolbar = (
    <header
      aria-label="Chat controls"
      data-layout="chat-toolbar"
      className="flex shrink-0 flex-wrap items-center gap-x-1 border-b border-[var(--border)] bg-[var(--surface-container-low)] px-1 sm:px-2"
    >
      <NavigationButtons compact />
      <TabsList className="h-9 shrink-0 rounded-none bg-transparent p-0">
        <TabsTrigger className="h-8 px-1.5 sm:px-3" active={chatMode === 'hermes'} aria-pressed={chatMode === 'hermes'} onClick={() => setChatMode('hermes')}>
          Hermes
        </TabsTrigger>
        <TabsTrigger className="h-8 px-1.5 sm:px-3" active={chatMode === 'dingtalk'} aria-pressed={chatMode === 'dingtalk'} onClick={() => setChatMode('dingtalk')}>
          DingTalk
        </TabsTrigger>
      </TabsList>
      {chatMode === 'hermes' ? (
        <div className="flex shrink-0 items-center">
          <Button
            size="sm"
            variant="ghost"
            className="h-9 shrink-0 gap-1 px-2 sm:px-3"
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
            className="h-9 shrink-0 gap-1 px-2 sm:px-3"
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
      {toolbar}

      <div className="flex min-h-0 flex-1 overflow-hidden">
        {showSessions ? (
          <>
            <SessionSidebar
              key={chat.profile}
              taskStatus={taskStatus}
              nativeActivity={chat.nativeActivity}
              className="shrink-0"
              style={{ width: panels.sessionsWidth }}
              sessions={chat.sessions}
              loading={chat.sessionsLoading}
              error={chat.sessionsError}
              activeId={chat.state.storedSessionId || chat.state.liveSessionId}
              activeLiveId={chat.state.liveSessionId}
              currentStatus={displayStatus}
              query={chat.query}
              onQueryChange={chat.setQuery}
              onSearch={chat.refreshSessions}
              onNew={() => chat.createSession()}
              onSelect={chat.resumeSession}
              onRename={chat.renameSession}
              onDelete={chat.removeSession}
              pinnedIds={chat.pinnedIds}
              onTogglePin={chat.togglePin}
              searching={chat.searching}
              profiles={chat.profiles}
              activeProfile={chat.profile}
              onSelectProfile={chat.selectProfile}
            />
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
          <Transcript
            messages={chat.state.messages.filter(message => !message.recovery)}
            tools={chat.state.tools}
            delegations={chat.state.delegations}
            title={chat.state.title}
            connectionState={chat.state.connectionState}
            displayStatus={displayStatus}
            statusDetail={displayStatus.detail}
            error={chat.state.error}
            sessionKey={
              chat.state.liveSessionId || chat.state.storedSessionId || ''
            }
          />
          <RecoveryPanel messages={chat.state.messages} uncertain={chat.state.hydrationUncertain} />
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
          <div style={{ display: chat.state.switching || chat.sessionSwitching ? 'none' : 'contents' }}>
          <Composer
            key={chat.attachmentOwner}
            attachmentOwner={chat.attachmentOwner}
            attachmentIsCurrent={chat.attachmentIsCurrent}
            attachmentStillOwned={chat.attachmentStillOwned}
            value={chat.draft}
            onChange={chat.updateDraft}
            onSend={chat.sendMessage}
            onQueue={chat.queueMessage}
            onSteer={chat.steerMessage}
            busySubmitting={chat.busySubmitting}
            onStop={chat.stop}
            running={chat.state.running}
            disabled={
              Boolean(chat.bootstrapError) || Boolean(chat.state.switching) || chat.sessionSwitching || chat.unverifiedOwner || chat.reasoningChanging
            }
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
            <SessionSidebar
              key={chat.profile}
              taskStatus={taskStatus}
              nativeActivity={chat.nativeActivity}
              className="h-full"
              sessions={chat.sessions}
              loading={chat.sessionsLoading}
              error={chat.sessionsError}
              activeId={chat.state.storedSessionId || chat.state.liveSessionId}
              activeLiveId={chat.state.liveSessionId}
              currentStatus={displayStatus}
              query={chat.query}
              onQueryChange={chat.setQuery}
              onSearch={chat.refreshSessions}
              onNew={async () => {
                await chat.createSession();
                setMobileSessionsOpen(false);
              }}
              onSelect={async (id) => {
                await chat.resumeSession(id);
                setMobileSessionsOpen(false);
              }}
              onRename={chat.renameSession}
              onDelete={chat.removeSession}
              pinnedIds={chat.pinnedIds}
              onTogglePin={chat.togglePin}
              searching={chat.searching}
              profiles={chat.profiles}
              activeProfile={chat.profile}
              onSelectProfile={chat.selectProfile}
            />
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
