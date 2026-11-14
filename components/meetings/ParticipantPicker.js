'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { X } from 'lucide-react';
import {
  filterParticipantOptions,
  parseParticipantChips,
  resolveParticipantInput,
  serializeChips,
} from '@/lib/meetingPipeline/participantMatch';

const SUGGESTION_LIMIT = 8;

// Module-level cache: options load once per browser session and are filtered
// client-side, so typing stays responsive regardless of vault size.
let optionsCache = null;
function loadOptions() {
  if (!optionsCache) {
    optionsCache = fetch('/api/meetings/participant-options').then(
      async (response) => {
        if (!response.ok) {
          optionsCache = null; // allow a retry on the next interaction
          throw new Error(`Failed to load participants (${response.status})`);
        }
        return response.json();
      },
    );
  }
  return optionsCache;
}

function Chip({ chip, onRemove, disabled }) {
  const label =
    chip.type === 'team' ? `@${chip.value}` : chip.value;
  const isHint = chip.type === 'hint';
  return (
    <span
      className={`inline-flex max-w-full items-center gap-1 rounded-full border px-2 py-0.5 text-xs ${
        chip.type === 'person'
          ? 'border-[var(--primary)] bg-[var(--surface-container-lowest)] text-[var(--text-primary)]'
          : chip.type === 'team'
            ? 'border-[var(--outline)] bg-[var(--surface-container-high)] text-[var(--text-secondary)]'
            : 'border-dashed border-[var(--outline)] bg-transparent text-[var(--text-muted)]'
      }`}
      title={
        chip.type === 'person'
          ? 'Confirmed attendee (existing People note)'
          : chip.type === 'team'
            ? 'Team — expands to its rostered members'
            : 'Hint only — passed to analysis, not guaranteed'
      }
    >
      <span className="truncate">{label}</span>
      {isHint && (
        <span className="shrink-0 text-[0.62rem] uppercase tracking-wide opacity-70">
          hint
        </span>
      )}
      <button
        type="button"
        onClick={onRemove}
        disabled={disabled}
        className="shrink-0 rounded-full p-0.5 text-[var(--text-muted)] hover:text-[var(--error)] disabled:opacity-30"
        aria-label={`Remove ${label}`}
      >
        <X size={12} />
      </button>
    </span>
  );
}

/**
 * Email-style participant picker: fuzzy suggestions across People notes,
 * aliases, DingTalk display names, and Teams; canonical chips for selected
 * people/teams; non-authoritative hint chips for anything unmatched.
 * Value is the serialized `participantsText` wire format (controlled).
 */
export default function ParticipantPicker({
  id = 'participant-picker',
  value,
  onChange,
  disabled = false,
  placeholder = 'Type a name, alias, or team — e.g. Leo, Alex, AI class',
}) {
  const [options, setOptions] = useState(null);
  const [optionsError, setOptionsError] = useState(null);
  const [draft, setDraft] = useState('');
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [notice, setNotice] = useState(null);
  const inputRef = useRef(null);
  const listboxId = `${id}-listbox`;

  useEffect(() => {
    let cancelled = false;
    loadOptions()
      .then((data) => {
        if (!cancelled) setOptions(data);
      })
      .catch((error) => {
        if (!cancelled) setOptionsError(error.message);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const retryOptions = useCallback(() => {
    setOptionsError(null);
    loadOptions()
      .then((data) => setOptions(data))
      .catch((error) => setOptionsError(error.message));
  }, []);

  const teamNames = useMemo(
    () => (options?.teams || []).map((team) => team.name),
    [options],
  );
  const flatOptions = useMemo(
    () => [...(options?.people || []), ...(options?.external || []), ...(options?.teams || [])],
    [options],
  );

  const chips = useMemo(
    () => parseParticipantChips(value, { teamNames }),
    [value, teamNames],
  );

  const suggestions = useMemo(
    () => filterParticipantOptions(draft, flatOptions, { limit: SUGGESTION_LIMIT }),
    [draft, flatOptions],
  );

  useEffect(() => {
    setActiveIndex((current) =>
      suggestions.length ? Math.min(current, suggestions.length - 1) : 0,
    );
  }, [suggestions.length]);

  const commitChips = useCallback(
    (nextChips) => {
      onChange(serializeChips(nextChips));
    },
    [onChange],
  );

  const addChip = useCallback(
    (chip) => {
      commitChips([...chips, chip]);
      setDraft('');
      setNotice(null);
      setOpen(false);
      inputRef.current?.focus();
    },
    [chips, commitChips],
  );

  const removeChip = useCallback(
    (index) => {
      commitChips(chips.filter((_, i) => i !== index));
    },
    [chips, commitChips],
  );

  const selectSuggestion = useCallback(
    (entry) => {
      const option = entry.option;
      if (option.kind === 'team') {
        addChip({ type: 'team', value: option.name });
      } else if (option.kind === 'person') {
        addChip({ type: 'person', value: option.name });
      } else {
        // External DingTalk name with no People note — stays a hint chip.
        addChip({ type: 'hint', value: option.name });
      }
    },
    [addChip],
  );

  /**
   * Enter/comma without an explicit selection: exact unique matches resolve,
   * multiple exact matches demand a choice, everything else becomes a hint.
   */
  const commitDraft = useCallback(() => {
    const text = draft.trim();
    if (!text) return;
    const resolution = resolveParticipantInput(text, flatOptions);
    if (resolution.status === 'ambiguous') {
      setNotice(
        `Multiple people match "${text}" — pick one from the list (arrow keys, then Enter).`,
      );
      setOpen(true);
      return;
    }
    if (resolution.status === 'unique') {
      addChip(resolution.chip);
      return;
    }
    addChip({ type: 'hint', value: text });
  }, [draft, flatOptions, addChip]);

  const handleKeyDown = (event) => {
    if (event.key === 'ArrowDown' && suggestions.length) {
      event.preventDefault();
      setOpen(true);
      setActiveIndex((i) => (i + 1) % suggestions.length);
      return;
    }
    if (event.key === 'ArrowUp' && suggestions.length) {
      event.preventDefault();
      setActiveIndex((i) => (i - 1 + suggestions.length) % suggestions.length);
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      if (open && suggestions.length) {
        selectSuggestion(suggestions[activeIndex]);
        return;
      }
      commitDraft();
      return;
    }
    if (event.key === ',') {
      event.preventDefault();
      commitDraft();
      return;
    }
    if (event.key === 'Escape') {
      if (open) {
        event.preventDefault();
        setOpen(false);
        setNotice(null);
      }
      return;
    }
    if (event.key === 'Backspace' && !draft && chips.length) {
      event.preventDefault();
      removeChip(chips.length - 1);
    }
  };

  return (
    <div className="space-y-1">
      <div
        className={`flex w-full flex-wrap items-center gap-1.5 rounded-md border px-2 py-1 text-xs ${
          disabled
            ? 'border-[var(--outline)] opacity-60'
            : 'border-[var(--outline)] bg-[var(--surface-container-lowest)] focus-within:ring-1 focus-within:ring-[var(--primary)]'
        }`}
      >
        {chips.map((chip, index) => (
          <Chip
            key={`${chip.type}:${chip.value}:${index}`}
            chip={chip}
            disabled={disabled}
            onRemove={() => removeChip(index)}
          />
        ))}
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-expanded={open && suggestions.length > 0}
          aria-controls={listboxId}
          aria-activedescendant={
            open && suggestions[activeIndex]
              ? `${id}-opt-${activeIndex}`
              : undefined
          }
          aria-autocomplete="list"
          value={draft}
          disabled={disabled}
          placeholder={chips.length ? '' : placeholder}
          onChange={(event) => {
            setDraft(event.target.value);
            setNotice(null);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onBlur={() => {
            setOpen(false);
            setNotice(null);
          }}
          onKeyDown={handleKeyDown}
          className="min-w-[8rem] flex-1 border-0 bg-transparent py-0.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus:ring-0 disabled:cursor-not-allowed"
        />
      </div>

      {open && suggestions.length > 0 && !disabled && (
        <ul
          id={listboxId}
          role="listbox"
          aria-label="Participant suggestions"
          className="relative z-10 max-h-56 overflow-y-auto rounded-md border border-[var(--outline)] bg-[var(--surface-container-lowest)] py-1 shadow-sm"
        >
          {suggestions.map((entry, index) => {
            const option = entry.option;
            const badge =
              option.kind === 'team'
                ? 'team'
                : option.kind === 'external'
                  ? 'DingTalk'
                  : null;
            const detail =
              option.kind === 'team'
                ? `${option.members.length} members`
                : entry.via && entry.via.toLowerCase() !== option.name.toLowerCase()
                  ? entry.via
                  : null;
            return (
              <li key={`${option.kind}:${option.name}`} role="none">
                <button
                  type="button"
                  role="option"
                  id={`${id}-opt-${index}`}
                  aria-selected={index === activeIndex}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => selectSuggestion(entry)}
                  onMouseEnter={() => setActiveIndex(index)}
                  className={`flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs ${
                    index === activeIndex
                      ? 'bg-[var(--surface-container-high)]'
                      : ''
                  }`}
                >
                  <span className="truncate text-[var(--text-primary)]">
                    {option.name}
                  </span>
                  {badge && (
                    <span className="shrink-0 rounded bg-[var(--surface-container-high)] px-1 text-[0.62rem] uppercase tracking-wide text-[var(--text-muted)]">
                      {badge}
                    </span>
                  )}
                  {detail && (
                    <span className="truncate text-[var(--text-muted)]">
                      {detail}
                    </span>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {(notice || optionsError) && (
        <p
          className={`text-[0.68rem] ${optionsError ? 'text-[var(--error)]' : 'text-[var(--text-secondary)]'}`}
        >
          {optionsError ? (
            <>
              {optionsError}{' '}
              <button
                type="button"
                onClick={retryOptions}
                className="underline hover:no-underline"
              >
                Retry
              </button>
            </>
          ) : (
            notice
          )}
        </p>
      )}
    </div>
  );
}
