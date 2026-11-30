'use client';

import React, { useEffect, useState } from 'react';
import { cn } from '@/lib/utils';

export const PREVIEW_SIZES = ['s', 'm', 'l'];

export const SIZE_CLASSES = {
  s: 'md:max-w-[33vw]',
  m: 'md:max-w-[50vw]',
  l: 'md:max-w-[67vw]',
};

const STORAGE_KEY = 'workdash.preview.size';

export function readStoredPreviewSize() {
  if (typeof window === 'undefined') return 'm';
  try {
    const value = window.localStorage.getItem(STORAGE_KEY);
    return PREVIEW_SIZES.includes(value) ? value : 'm';
  } catch {
    return 'm';
  }
}

function storePreviewSize(size) {
  try {
    window.localStorage.setItem(STORAGE_KEY, size);
  } catch {
    // storage unavailable (private mode) — size stays session-only
  }
}

export function usePreviewSize() {
  const [size, setSize] = useState('m');
  useEffect(() => {
    setSize(readStoredPreviewSize());
  }, []);
  const changeSize = (next) => {
    setSize(next);
    storePreviewSize(next);
  };
  return [size, changeSize];
}

export function PreviewSizeControl({ size, changeSize }) {
  return (
    <div
      className="mr-1 flex items-center gap-0.5 rounded-lg bg-[var(--surface-container-low)] p-0.5"
      role="group"
      aria-label="Preview size"
    >
      {PREVIEW_SIZES.map((option) => (
        <button
          key={option}
          type="button"
          onClick={() => changeSize(option)}
          aria-pressed={size === option}
          aria-label={`Preview size ${option.toUpperCase()}`}
          title={`Preview size ${option.toUpperCase()}`}
          className={cn(
            'rounded-md px-2 py-1 text-[11px] font-semibold uppercase transition',
            size === option
              ? 'bg-[var(--surface-card)] text-[var(--primary)] shadow-sm'
              : 'text-[var(--text-secondary)] hover:bg-[var(--surface-container-high)]',
          )}
        >
          {option}
        </button>
      ))}
    </div>
  );
}
