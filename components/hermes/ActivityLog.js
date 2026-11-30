'use client';

import { Badge } from '@/components/ui/badge';

function levelVariant(level) {
  if (level === 'error') return 'destructive';
  if (level === 'warning') return 'priority-medium';
  return 'secondary';
}

const DIAGNOSTIC_KINDS = new Set([
  'connection',
  'approval',
  'clarify',
  'background',
  'delegation',
  'error',
  'prompt',
  'status',
]);

export default function ActivityLog({ activity, statusText }) {
  const recentActivity = activity
    .filter((item) => DIAGNOSTIC_KINDS.has(item.kind))
    .slice(-30)
    .reverse();

  return (
    <div className="space-y-2">
      {statusText ? <p className="text-xs text-[var(--text-secondary)]">{statusText}</p> : null}
      {recentActivity.length === 0 ? (
        <p className="text-xs text-[var(--text-muted)]">No diagnostic events yet.</p>
      ) : (
        <ul className="space-y-2">
          {recentActivity.map((item) => (
            <li key={item.id} className="rounded-lg bg-[var(--surface-card)] px-2 py-1.5 text-xs">
              <div className="flex items-center gap-2">
                <Badge variant={levelVariant(item.level)}>{item.kind}</Badge>
                {item.at ? (
                  <span className="text-[var(--text-muted)]">
                    {new Date(item.at).toLocaleTimeString()}
                  </span>
                ) : null}
              </div>
              <div className="mt-1 break-words text-[var(--text-secondary)]">{item.text}</div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
