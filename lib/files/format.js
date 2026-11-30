/**
 * lib/files/format.js — canonical byte-size formatting for the UI.
 *
 * Single source of truth for rendering file sizes on the files, exchange,
 * meetings and settings pages. Input is a byte count (fs.Stats.size or
 * File.size); null/undefined/non-finite values (e.g. directories) render
 * as an em-dash placeholder.
 */

const KiB = 1024;
const MiB = 1024 * KiB;
const GiB = 1024 * MiB;
const TiB = 1024 * GiB;

export function formatBytes(bytes) {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) {
    return '—';
  }
  if (bytes < KiB) return `${Math.round(bytes)} B`;
  if (bytes < MiB) return `${(bytes / KiB).toFixed(1)} KB`;
  if (bytes < GiB) return `${(bytes / MiB).toFixed(1)} MB`;
  if (bytes < TiB) return `${(bytes / GiB).toFixed(2)} GB`;
  return `${(bytes / TiB).toFixed(2)} TB`;
}
