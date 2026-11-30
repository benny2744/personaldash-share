import { toDateStr } from './dates.js';

// Vault date-only values reach the API as UTC midnight. Preserve the written
// day for those values; a timed entry belongs to its local calendar day.
export function taskDueDay(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const iso = date.toISOString();
  return iso.endsWith('T00:00:00.000Z') ? iso.slice(0, 10) : toDateStr(date);
}

export function taskDueOffset(value, today = new Date()) {
  const due = taskDueDay(value);
  if (!due) return null;
  // Subtract day keys at a common offset, including across DST transitions.
  return (Date.parse(due) - Date.parse(toDateStr(today))) / 86_400_000;
}
