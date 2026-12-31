'use client';

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  AudioLines,
  Brain,
  CornerUpRight,
  ListPlus,
  Loader2,
  Mic,
  MicOff,
  Paperclip,
  SendHorizontal,
  Square,
} from 'lucide-react';
import RunActivity from './RunActivity';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { Badge } from '@/components/ui/badge';
import {
  ATTACH_ACCEPT,
  extractPastedImages,
  isPastedImage,
  readDroppedFiles,
  stageAttachments,
} from '@/lib/hermes/attachments';
import { curateCommandPalette, composerKeyAction } from '@/lib/hermes/commandStatus';
import { eligibleBusyInput } from '@/lib/hermes/busyInput';
import { restoreSubmissionFiles, submissionFileError } from '@/lib/hermes/submissionOwnership';
import { VOICE_MAX_SECONDS } from '@/lib/hermes/voiceRecording';
import useVoiceDictation from '@/hooks/useVoiceDictation';
import ComposerGrip from '@/components/chat/ComposerGrip';
import ModelPicker from './ModelPicker';
import { scrollWithinOverflowParent } from '@/lib/hermes/scrollWithin';
import { cn } from '@/lib/utils';

/** Only file drags are attachment drops; text drags keep native textarea behavior. */
function isFileDrag(event) {
  return Array.from(event.dataTransfer?.types || []).includes('Files');
}

function AttachmentThumbnail({ file }) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    if (!file.type.startsWith('image/')) return undefined;
    const next = URL.createObjectURL(file);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [file]);
  return url ? <img src={url} alt="" className="mr-1 h-8 w-8 rounded object-cover" /> : null;
}

export default function Composer({
  value,
  attachmentOwner,
  attachmentIsCurrent,
  attachmentStillOwned,
  onFilesDetached,
  onChange,
  onSend,
  onQueue,
  onSteer,
  busySubmitting,
  onStop,
  running,
  disabled,
  sendDisabled,
  switching,
  offline,
  chatState,
  displayStatus,
  commandNotice,
  commandCatalog,
  models,
  currentModel,
  currentProvider,
  currentTier,
  pendingModel,
  modelsLoading,
  modelSwitching,
  modelQueued,
  modelNotice,
  onSwitchModel,
  draftReasoning,
  onReasoningChange,
  reasoningChanging,
  reasoningError,
  liveVoice,
  composerHeight,
  onComposerHeightChange,
}) {
  const fileRef = useRef(null);
  const textareaRef = useRef(null);
  const listId = useId();
  const optionRefs = useRef([]);
  const dragDepthRef = useRef(0);
  const [files, setFiles] = useState([]);
  // Async drop reads resolve after the event; use the latest staged list so a
  // user's immediate badge removal is not resurrected by a slow entry callback.
  const filesRef = useRef(files);
  filesRef.current = files;
  // Switching chats replaces this composer, and staged files go with it.
  const onFilesDetachedRef = useRef(onFilesDetached);
  onFilesDetachedRef.current = onFilesDetached;
  useEffect(() => () => { if (filesRef.current.length) onFilesDetachedRef.current?.(); }, []);
  const [fileError, setFileError] = useState('');
  const [pasteError, setPasteError] = useState('');
  const pasteBlocked = Boolean(pasteError);
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const [paletteClosed, setPaletteClosed] = useState(false);
  const [selectedCommand, setSelectedCommand] = useState(0);
  const query = /^\/([^\s/]*)$/.exec(value)?.[1]?.toLowerCase();
  const options = useMemo(() => query == null || paletteClosed ? [] :
    curateCommandPalette(commandCatalog, query).slice(0, 60), [commandCatalog, query, paletteClosed]);
  useEffect(() => {
    if (options.length) scrollWithinOverflowParent(optionRefs.current[selectedCommand % options.length]);
  }, [selectedCommand, options.length]);
  const [processingFiles, setProcessingFiles] = useState([]);
  const [dragOver, setDragOver] = useState(false);
  // null = auto-grow with content (CSS-capped); a number = manual height set
  // by dragging the grip. CSS caps both against the space available for chat.
  const manualHeight =
    typeof composerHeight === 'number' ? composerHeight : null;

  // Auto-grow: recompute the box height from content on every draft change so
  // long prompts expand until the viewport cap. The saved height owns the
  // box in manual mode.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el || manualHeight != null) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [value, manualHeight]);

  const owned = () => !attachmentIsCurrent || attachmentIsCurrent(attachmentOwner);

  const voice = useVoiceDictation({
    offline,
    disabled,
    busy: running,
    onPartial: ({ merged }) => { if (owned()) onChange?.(merged); },
    onReset: (baseText) => { if (owned()) onChange?.(baseText); },
  });
  const { voiceState, voiceError, elapsed, micEnabled } = voice;

  // Same gating as the paperclip: running turns may still stage the next
  // message's attachments, but bootstrap/switch, offline, and recording do not.
  const attachmentsUnavailable =
    disabled || offline || voiceState === 'recording';

  const canSend =
    !disabled &&
    !sendDisabled &&
    !sending &&
    !pasteBlocked &&
    !modelSwitching &&
    !offline &&
    !running &&
    voiceState !== 'recording' &&
    processingFiles.length === 0 &&
    (Boolean(value.trim()) || files.length > 0);

  async function handleSend() {
    if (!canSend || sendingRef.current || !owned()) return;
    sendingRef.current = true;
    setSending(true);
    voice.freeze();
    const pending = files.slice();
    filesRef.current = [];
    setFiles([]);
    setFileError('');
    setProcessingFiles(pending);
    try {
      await onSend?.(value, pending);
    } catch (error) {
      if (attachmentStillOwned && !attachmentStillOwned(attachmentOwner)) return;
      const outcome = restoreSubmissionFiles(error, pending, filesRef.current);
      filesRef.current = outcome.files;
      setFiles(outcome.files);
      setFileError((currentError) => submissionFileError(currentError, outcome.message));
    } finally {
      if (!attachmentStillOwned || attachmentStillOwned(attachmentOwner)) {
        setProcessingFiles([]);
        sendingRef.current = false;
        setSending(false);
      }
    }
  }

  const busyContext = {
    files: files.length,
    processing: processingFiles.length,
    recording: voiceState === 'recording',
    liveVoiceActive: Boolean(liveVoice?.active),
    disabled: Boolean(disabled || sendDisabled),
    offline: Boolean(offline),
    pasteBlocked: Boolean(pasteBlocked),
  };
  const canBusy = eligibleBusyInput({
    state: chatState, context: busyContext, text: value,
    modelSwitching, locked: busySubmitting || sending,
  }).ok;

  function handleBusy(action) {
    if (!canBusy || sendingRef.current || !owned()) return;
    if (action === 'queue') onQueue?.(value, busyContext);
    else if (action === 'steer') onSteer?.(value, busyContext);
  }

  function onKeyDown(event) {
    const action = composerKeyAction({ key: event.key, shiftKey: event.shiftKey,
      isComposing: event.nativeEvent.isComposing, keyCode: event.keyCode,
      paletteOpen: options.length > 0, running });
    if (action === 'ignore') return;
    event.preventDefault();
    if (action === 'palette-close') { setPaletteClosed(true); return; }
    if (action === 'palette-move') { setSelectedCommand((current) => (current + (event.key === 'ArrowDown' ? 1 : options.length - 1)) % options.length); return; }
    if (action === 'palette-select') { handleDraftChange(`/${options[selectedCommand % options.length].name} `); setPaletteClosed(true); return; }
    if (action === 'queue') handleBusy('queue');
    else if (action === 'send') handleSend();
  }

  function handleDraftChange(nextValue) {
    if (voice.isLive() && nextValue !== voice.getLastApplied()) {
      // User edited away from the latest ASR hypothesis — stop overwriting.
      voice.freeze();
    }
    setPaletteClosed(false);
    setSelectedCommand(0);
    onChange?.(nextValue);
  }

  function addIncomingFiles(incoming, extraErrors = []) {
    if (!owned()) return;
    const { files: nextFiles, errors } = stageAttachments(
      filesRef.current,
      incoming,
    );
    const allErrors = [...extraErrors, ...errors];
    if (allErrors.length && [...filesRef.current, ...incoming].some(isPastedImage)) {
      setPasteError(allErrors.join(' '));
      return;
    }
    filesRef.current = nextFiles;
    setFiles(nextFiles);
    if (!pasteBlocked || allErrors.length) setFileError(allErrors.join(' '));
  }

  function resetFileDrag() {
    dragDepthRef.current = 0;
    setDragOver(false);
  }

  function handleDragEnter(event) {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setDragOver(true);
  }

  function handleDragOver(event) {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    if (event.dataTransfer) {
      // Keep copy even when staging is unavailable so drop still fires and can
      // explain the refusal instead of silently opening the file in the browser.
      event.dataTransfer.dropEffect = 'copy';
    }
  }

  function handleDragLeave(event) {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    dragDepthRef.current -= 1;
    if (dragDepthRef.current <= 0) resetFileDrag();
  }

  function handleDrop(event) {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    resetFileDrag();
    if (attachmentsUnavailable) {
      setFileError('Attachments are unavailable right now.');
      return;
    }
    readDroppedFiles(event.dataTransfer)
      .then(({ files: droppedFiles, directories, unreadable }) => {
        const errors = [];
        if (directories.length > 0) {
          errors.push(`Folders aren't supported: ${directories.join(', ')}`);
        }
        if (unreadable.length > 0) {
          errors.push(`Could not read: ${unreadable.join(', ')}`);
        }
        addIncomingFiles(droppedFiles, errors);
      })
      .catch(() => {
        if (!owned()) return;
        setFileError('Could not read the dropped files.');
      });
  }

  function handlePaste(event) {
    if (!owned()) return;
    const { files: pasted, errors, recognized } = extractPastedImages(event.clipboardData);
    if (!recognized) return;
    const hasText = Array.from(event.clipboardData?.types || []).some((type) => type === 'text/plain' || type === 'text/html');
    if (!hasText) event.preventDefault();
    const staged = stageAttachments(filesRef.current, pasted);
    if (attachmentsUnavailable || errors.length || staged.errors.length) {
      setPasteError([...errors, ...staged.errors, ...(attachmentsUnavailable ? ['Attachments are unavailable right now.'] : [])].join(' '));
      return;
    }
    setPasteError('');
    filesRef.current = staged.files;
    setFiles(staged.files);
    setFileError('');
  }

  function handleFileSelection(event) {
    if (!owned()) return;
    const selected = Array.from(event.target.files || []);
    addIncomingFiles(selected);
    event.target.value = '';
  }

  if (switching) return (
    <div className="flex items-end gap-2 border-t border-[var(--border)] p-3">
      <textarea aria-label="Message Hermes" disabled value="" readOnly className="min-w-0 flex-1 resize-none" rows={1} />
      <button type="button" aria-label="Send" disabled>Send</button>
    </div>
  );

  return (
    <div
      data-layout="chat-composer"
      className="chat-composer @container relative flex min-h-0 max-h-full flex-col border-t border-[var(--border)] bg-[var(--surface-card)] px-2 pt-2 sm:px-3 sm:pt-3"
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {dragOver ? (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center border-2 border-dashed border-[color:color-mix(in_srgb,var(--accent)_55%,transparent)] bg-[color:color-mix(in_srgb,var(--surface-card)_88%,transparent)]"
        >
          <span className="rounded-full bg-[var(--accent-muted)] px-3 py-1 text-xs font-semibold text-[var(--accent)]">
            {attachmentsUnavailable
              ? 'Attachments unavailable'
              : 'Drop files to attach'}
          </span>
        </div>
      ) : null}
      <div data-composer-auxiliary data-scroll-region="chat-composer-notices" className="chat-composer-auxiliary min-h-0 overflow-auto">
        <RunActivity state={chatState} status={displayStatus} />
        {modelNotice ? <div role="status" className="mb-2 whitespace-pre-wrap break-words text-xs text-[var(--text-secondary)]">{modelNotice}</div> : null}
        {commandNotice ? <div role="status" className="mb-2 whitespace-pre-wrap break-words text-xs text-[var(--text-secondary)]">{commandNotice}</div> : null}
        {reasoningError ? <div role="alert" className="mb-2 break-words text-xs text-[var(--error)]">{reasoningError}</div> : null}
        {query != null && !paletteClosed && (
          <div role="status" className="text-xs text-[var(--text-secondary)]">
            {!commandCatalog && 'Skill and plugin catalog unavailable or loading.'}
            {[commandCatalog?.warning, commandCatalog?.plugin_discovery_error].filter(w => typeof w === 'string' && w.trim()).join(' ')}
          </div>
        )}
        {(offline ||
          voiceError ||
          fileError || pasteError ||
          voiceState === 'recording' ||
          liveVoice?.active ||
          liveVoice?.error) && (
          <div className="mb-2 flex flex-wrap items-center gap-2 text-xs text-[var(--text-secondary)]">
            {offline ? <span>Offline — sending disabled</span> : null}

            {voiceState === 'recording' ? (
              <Badge variant="destructive" pill>
                Recording {elapsed}s / {VOICE_MAX_SECONDS}s
              </Badge>
            ) : null}
            {liveVoice?.active ? (
              <Badge variant="secondary" pill>
                Live voice: {liveVoice.status}
                {liveVoice.status !== 'idle' ? (
                  <button
                    type="button"
                    className="ml-1 underline"
                    onClick={liveVoice.toggleMute}
                  >
                    {liveVoice.muted ? 'unmute' : 'mute'}
                  </button>
                ) : null}
              </Badge>
            ) : null}
            {liveVoice?.error ? (
              <span className="text-[var(--error)]">{liveVoice.error}</span>
            ) : null}
            {voiceError ? (
              <span className="text-[var(--error)]">{voiceError}</span>
            ) : null}
            {pasteError ? (
              <span aria-live="polite" className="text-[var(--error)]">
                {pasteError} <button type="button" className="underline" onClick={() => setPasteError('')}>Dismiss</button>
              </span>
            ) : null}
            {fileError ? (
              <span aria-live="polite" className="text-[var(--error)]">
                {fileError}
              </span>
            ) : null}
          </div>
        )}
        {processingFiles.length > 0 ? (
          <div className="mb-2 flex flex-wrap gap-2">
            {processingFiles.map((file, index) => (
              <Badge key={`processing-${file.name}-${index}`} variant="secondary">
                <Loader2 size={12} className="mr-1 animate-spin" />
                {file.name}
              </Badge>
            ))}
          </div>
        ) : null}
        {files.length > 0 ? (
          <div className="mb-2 flex flex-wrap gap-2">
            {files.map((file, index) => (
              <Badge key={`${file.name}-${index}`} variant="secondary">
                <AttachmentThumbnail file={file} />
                {file.name}
                <button
                  type="button"
                  className="ml-1 opacity-70 hover:opacity-100"
                  aria-label={`Remove ${file.name}`}
                  onClick={() => {
                    const next = filesRef.current.filter((_, i) => i !== index);
                    filesRef.current = next;
                    setFiles(next);
                  }}
                >
                  ×
                </button>
              </Badge>
            ))}
          </div>
        ) : null}
        {options.length > 0 ? (
          <div id={listId} role="listbox" aria-label="Slash commands" className="rounded border border-[var(--border)] bg-[var(--surface-card)] text-sm">
            {options.map((item, index) => (
              <button
                type="button"
                role="option"
                id={`${listId}-${index}`}
                ref={(node) => { optionRefs.current[index] = node; }}
                aria-selected={index === selectedCommand % options.length}
                key={item.name}
                className={cn('flex w-full flex-wrap gap-x-2 px-3 py-2 text-left hover:bg-[var(--accent-muted)]', index === selectedCommand % options.length && 'bg-[var(--accent-muted)]')}
                onClick={() => { handleDraftChange(`/${item.name} `); setPaletteClosed(true); textareaRef.current?.focus({ preventScroll: true }); }}
              >
                <strong>/{item.name}</strong>{item.argHint ? <span>{item.argHint}</span> : null}<span>{item.description}</span><span className="text-xs text-[var(--text-secondary)]">{item.category}</span>
              </button>
            ))}
          </div>
        ) : null}
      </div>
      <ComposerGrip
        targetRef={textareaRef}
        height={manualHeight}
        onChange={onComposerHeightChange}
        onReset={() => onComposerHeightChange?.(null)}
      />
      <div data-layout="chat-compose-surface" className="flex min-h-0 flex-col gap-0.5 rounded-xl bg-[var(--surface-container-low)] px-1.5 pb-1.5 focus-within:ring-2 focus-within:ring-[var(--accent)]">
        <input
          ref={fileRef}
          type="file"
          accept={ATTACH_ACCEPT}
          className="hidden"
          multiple
          onChange={handleFileSelection}
        />
        <Textarea
          ref={textareaRef}
          aria-controls={options.length ? listId : undefined}
          aria-activedescendant={options.length ? `${listId}-${selectedCommand % options.length}` : undefined}
          aria-autocomplete="list"
          value={value}
          onChange={(event) => handleDraftChange(event.target.value)}
          onKeyDown={onKeyDown}
          onPaste={handlePaste}
          disabled={disabled || offline || voiceState === 'recording'}
          placeholder={
            offline
              ? 'Reconnect to send messages…'
              : voiceState === 'recording'
                ? 'Listening… transcript appears here'
                : 'Message Hermes…'
          }
          aria-label="Message Hermes"
          title={running ? 'Enter to queue, Shift+Enter for a new line' : 'Enter to send, Shift+Enter for a new line'}
          className="chat-draft chat-plain min-h-9 resize-none overflow-y-auto border-0 bg-transparent px-2 py-2 text-base focus:border-0 focus:ring-0 sm:text-sm"
          data-manual-height={manualHeight != null ? '' : undefined}
          style={manualHeight != null ? { height: manualHeight } : undefined}
          rows={1}
        />
        <div data-layout="chat-composer-controls" className="flex shrink-0 items-center gap-0 @min-[28rem]:gap-0.5">
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="shrink-0"
            disabled={attachmentsUnavailable}
            onClick={() => fileRef.current?.click()}
            aria-label="Attach file"
            title="Attach file (image, PDF, Office document, text)"
          >
            <Paperclip size={18} />
          </Button>
          {voiceState === 'recording' ? (
            <>
              <Button
                type="button"
                size="icon"
                variant="destructive"
                className="shrink-0"
                onClick={voice.stop}
                aria-label="Stop recording"
                title="Stop recording"
              >
                <Square size={16} />
              </Button>
              <Button
                type="button"
                size="icon"
                variant="ghost"
                className="shrink-0"
                onClick={voice.cancel}
                aria-label="Cancel recording"
                title="Cancel recording"
              >
                <MicOff size={18} />
              </Button>
            </>
          ) : (
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="shrink-0"
              disabled={!micEnabled || liveVoice?.active}
              onClick={() => voice.start(value)}
              aria-label="Voice input"
              title="Voice input (Qwen realtime ASR)"
            >
              <Mic size={18} />
            </Button>
          )}
          {liveVoice ? (
            <Button
              type="button"
              size="icon"
              variant={liveVoice.active ? 'destructive' : 'ghost'}
              className={cn(
                'shrink-0',
                liveVoice.active &&
                  liveVoice.status === 'listening' &&
                  'animate-pulse',
              )}
              disabled={disabled || offline || voiceState === 'recording'}
              onClick={liveVoice.onToggle}
              aria-label={
                liveVoice.active ? 'End live voice' : 'Start live voice'
              }
              title={
                liveVoice.active
                  ? `End live voice (${liveVoice.status})`
                  : 'Live voice — full-duplex Qwen realtime, delegates to Hermes'
              }
            >
              <AudioLines size={18} />
            </Button>
          ) : null}
          <ModelPicker
            models={models}
            currentModel={currentModel}
            currentProvider={currentProvider}
            currentTier={currentTier}
            pendingModel={pendingModel}
            loading={modelsLoading}
            switching={modelSwitching}
            disabled={disabled || offline || modelQueued || sending}
            onSelect={onSwitchModel}
          />
          <label className="relative flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-container-high)] has-disabled:hover:bg-transparent has-disabled:[&>svg]:opacity-50 focus-within:ring-2 focus-within:ring-[var(--accent)] @min-[28rem]:w-auto @min-[28rem]:focus-within:ring-0">
            <span className="sr-only">Reasoning level</span>
            <Brain size={18} aria-hidden="true" className="@min-[28rem]:hidden" />
            <select
              aria-label="Reasoning level"
              title={`Reasoning level: ${chatState.liveSessionId || chatState.storedSessionId ? (chatState.reasoningEffort ?? 'Reasoning unavailable') : (draftReasoning || 'Profile default')}${chatState.reasoningWire && chatState.reasoningWire !== chatState.reasoningEffort ? ` (sent as ${chatState.reasoningWire})` : ''}`}
              value={chatState.liveSessionId || chatState.storedSessionId ? (chatState.reasoningEffort ?? '') : draftReasoning}
              disabled={disabled || offline || running || busySubmitting || sending || modelSwitching || modelQueued || reasoningChanging || Boolean((chatState.liveSessionId || chatState.storedSessionId) && chatState.reasoningEffort === null)}
              onChange={(event) => onReasoningChange(event.target.value)}
              className="absolute inset-0 h-9 w-full cursor-pointer border-0 opacity-0 @min-[28rem]:static @min-[28rem]:w-auto @min-[28rem]:rounded-lg @min-[28rem]:bg-transparent @min-[28rem]:px-2 @min-[28rem]:text-xs @min-[28rem]:opacity-100 @min-[28rem]:hover:bg-[var(--surface-container-high)] @min-[28rem]:hover:text-[var(--text-primary)] @min-[28rem]:focus-visible:outline-none @min-[28rem]:focus-visible:ring-2 @min-[28rem]:focus-visible:ring-[var(--accent)] disabled:cursor-default @min-[28rem]:disabled:opacity-50"
            >
              <option value="" disabled={Boolean(chatState.liveSessionId || chatState.storedSessionId)}>{chatState.liveSessionId || chatState.storedSessionId ? (chatState.reasoningEffort === null ? 'Reasoning unavailable' : 'Provider default') : 'Profile default'}</option>
              {['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].map(level => <option key={level} value={level}>{level}</option>)}
            </select>
          </label>

          <div className="flex-1" />
          {running ? (
            <>
              <Button
                size="icon"
                className="shrink-0 @min-[40rem]:w-auto @min-[40rem]:px-3"
                disabled={!canBusy}
                onClick={() => handleBusy('queue')}
                aria-label="Queue next"
                title="Queue next (Enter)"
              >
                <ListPlus size={16} />
                <span className="hidden text-xs @min-[40rem]:inline">Queue next</span>
              </Button>
              <Button
                size="icon"
                variant="secondary"
                className="shrink-0 @min-[40rem]:w-auto @min-[40rem]:px-3"
                disabled={!canBusy}
                onClick={() => handleBusy('steer')}
                aria-label="Steer current"
                title="Steer the current response"
              >
                <CornerUpRight size={16} />
                <span className="hidden text-xs @min-[40rem]:inline">Steer current</span>
              </Button>
              <Button
                size="icon"
                variant="destructive"
                className="shrink-0 @min-[40rem]:w-auto @min-[40rem]:px-3"
                onClick={() => onStop?.()}
                aria-label="Stop"
                title="Stop the current response (may discard queued input)"
              >
                <Square size={16} />
                <span className="hidden text-xs @min-[40rem]:inline">Stop</span>
              </Button>
            </>
          ) : (
            <Button
              size="icon"
              className="shrink-0 @min-[32rem]:w-auto @min-[32rem]:px-3"
              disabled={!canSend}
              onClick={handleSend}
              aria-label="Send"
              title="Send (Enter)"
            >
              <SendHorizontal size={16} />
              <span className="hidden text-xs @min-[32rem]:inline">Send</span>
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
