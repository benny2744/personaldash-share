'use client';

import { useEffect, useRef, useState } from 'react';
import {
  AudioLines,
  Loader2,
  Mic,
  MicOff,
  Paperclip,
  SendHorizontal,
  Square,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { Badge } from '@/components/ui/badge';
import {
  ATTACH_ACCEPT,
  readDroppedFiles,
  stageAttachments,
} from '@/lib/hermes/attachments';
import { VOICE_MAX_SECONDS } from '@/lib/hermes/voiceRecording';
import useVoiceDictation from '@/hooks/useVoiceDictation';
import ComposerGrip from '@/components/chat/ComposerGrip';
import ModelPicker from './ModelPicker';
import { cn } from '@/lib/utils';

/** Only file drags are attachment drops; text drags keep native textarea behavior. */
function isFileDrag(event) {
  return Array.from(event.dataTransfer?.types || []).includes('Files');
}

export default function Composer({
  value,
  onChange,
  onSend,
  onStop,
  running,
  disabled,
  offline,
  statusText,
  models,
  currentModel,
  currentTier,
  pendingModel,
  modelsLoading,
  modelSwitching,
  onSwitchModel,
  liveVoice,
  composerHeight,
  onComposerHeightChange,
}) {
  const fileRef = useRef(null);
  const textareaRef = useRef(null);
  const dragDepthRef = useRef(0);
  const [files, setFiles] = useState([]);
  // Async drop reads resolve after the event; use the latest staged list so a
  // user's immediate badge removal is not resurrected by a slow entry callback.
  const filesRef = useRef(files);
  filesRef.current = files;
  const [fileError, setFileError] = useState('');
  const [processingFiles, setProcessingFiles] = useState([]);
  const [dragOver, setDragOver] = useState(false);
  // null = auto-grow with content (CSS-capped); a number = manual height set
  // by dragging the grip. Manual height never exceeds 55dvh via CSS min().
  const manualHeight =
    typeof composerHeight === 'number' ? composerHeight : null;

  // Auto-grow: recompute the box height from content on every draft change so
  // long prompts expand up to the max-h-40 cap instead of scrolling in a
  // two-row box. Skipped in manual mode (the saved height owns the box).
  useEffect(() => {
    const el = textareaRef.current;
    if (!el || manualHeight != null) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [value, manualHeight]);

  const voice = useVoiceDictation({
    offline,
    disabled,
    busy: running,
    onPartial: ({ merged }) => onChange?.(merged),
    onReset: (baseText) => onChange?.(baseText),
  });
  const { voiceState, voiceError, elapsed, micEnabled } = voice;

  // Same gating as the paperclip: running turns may still stage the next
  // message's attachments, but bootstrap/switch, offline, and recording do not.
  const attachmentsUnavailable =
    disabled || offline || voiceState === 'recording';

  const canSend =
    !disabled &&
    !offline &&
    !running &&
    voiceState !== 'recording' &&
    processingFiles.length === 0 &&
    (Boolean(value.trim()) || files.length > 0);

  async function handleSend() {
    if (!canSend) return;
    voice.freeze();
    const pending = files.slice();
    setFiles([]);
    setFileError('');
    setProcessingFiles(pending);
    try {
      await onSend?.(value, pending);
    } catch (error) {
      if (error?.code === 'ATTACHMENT_ABORT') {
        setFiles(pending);
      }
    } finally {
      setProcessingFiles([]);
    }
  }

  function onKeyDown(event) {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      handleSend();
    }
  }

  function handleDraftChange(nextValue) {
    if (voice.isLive() && nextValue !== voice.getLastApplied()) {
      // User edited away from the latest ASR hypothesis — stop overwriting.
      voice.freeze();
    }
    onChange?.(nextValue);
  }

  function addIncomingFiles(incoming, extraErrors = []) {
    const { files: nextFiles, errors } = stageAttachments(
      filesRef.current,
      incoming,
    );
    const allErrors = [...extraErrors, ...errors];
    setFiles(nextFiles);
    setFileError(allErrors.join(' '));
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
        setFileError('Could not read the dropped files.');
      });
  }

  function handleFileSelection(event) {
    const selected = Array.from(event.target.files || []);
    addIncomingFiles(selected);
    event.target.value = '';
  }

  return (
    <div
      className="relative border-t border-[var(--border)] bg-[var(--surface-card)] px-3 py-3 sm:px-4"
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
      <ComposerGrip
        targetRef={textareaRef}
        height={manualHeight}
        onChange={onComposerHeightChange}
        onReset={() => onComposerHeightChange?.(null)}
      />
      {(statusText ||
        offline ||
        voiceError ||
        fileError ||
        voiceState === 'recording' ||
        liveVoice?.active ||
        liveVoice?.error) && (
        <div className="mb-2 flex flex-wrap items-center gap-2 text-xs text-[var(--text-secondary)]">
          {offline ? <span>Offline — sending disabled</span> : null}
          {!offline && statusText ? <span>{statusText}</span> : null}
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
              {file.name}
              <button
                type="button"
                className="ml-1 opacity-70 hover:opacity-100"
                onClick={() =>
                  setFiles((current) => current.filter((_, i) => i !== index))
                }
              >
                ×
              </button>
            </Badge>
          ))}
        </div>
      ) : null}
      <div className="flex flex-col gap-2">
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
          value={value}
          onChange={(event) => handleDraftChange(event.target.value)}
          onKeyDown={onKeyDown}
          disabled={disabled || offline || voiceState === 'recording'}
          placeholder={
            offline
              ? 'Reconnect to send messages…'
              : voiceState === 'recording'
                ? 'Listening… transcript appears here'
                : 'Message Hermes… (Enter to send, Shift+Enter for newline)'
          }
          className={cn(
            'w-full resize-none overflow-y-auto bg-[var(--surface-container-low)]',
            manualHeight != null ? 'min-h-0' : 'min-h-[52px] max-h-40',
          )}
          style={
            manualHeight != null
              ? { height: `min(${manualHeight}px, 55dvh)` }
              : undefined
          }
          rows={2}
        />
        <div className="flex items-center gap-2">
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="shrink-0"
            disabled={disabled || offline || voiceState === 'recording'}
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
          <div
            className="mx-0.5 h-5 w-px shrink-0 bg-[var(--border)]"
            aria-hidden="true"
          />
          <ModelPicker
            models={models}
            currentModel={currentModel}
            currentTier={currentTier}
            pendingModel={pendingModel}
            loading={modelsLoading}
            switching={modelSwitching}
            disabled={disabled || offline}
            onSelect={onSwitchModel}
          />
          <div className="flex-1" />
          {running ? (
            <Button
              type="button"
              variant="destructive"
              className="shrink-0"
              onClick={() => onStop?.()}
            >
              <Square size={16} />
              Stop
            </Button>
          ) : (
            <Button
              type="button"
              className="shrink-0"
              disabled={!canSend}
              onClick={handleSend}
            >
              <SendHorizontal size={16} />
              Send
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
