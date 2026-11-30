'use client';

const colors = {
  neutral: 'bg-gray-400', working: 'bg-blue-500 motion-safe:animate-pulse',
  attention: 'bg-amber-500', complete: 'bg-green-600', failure: 'bg-red-600',
};
export default function StatusIndicator({ status, compact = false, detail = '' }) {
  status = status?.label ? status : { tone: 'neutral', label: 'Unknown' };
  const tooltip = [status.label, detail].filter(Boolean).join(' · ');
  return <span title={tooltip} aria-label={compact ? tooltip : undefined} className="inline-flex min-w-0 items-center gap-1.5 text-xs text-[var(--text-secondary)]">
    <span aria-hidden="true" className={`h-2 w-2 shrink-0 rounded-full ${colors[status.tone] || colors.neutral}`} />
    {compact ? <span className="sr-only">{status.label}</span> : <span className="truncate">{status.label}</span>}
  </span>;
}
