'use client';

import { useEffect, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { isRunStatusActive } from '@/lib/hermes/commandStatus';
import {
  formatRunElapsed,
  selectRunActivity,
} from '@/lib/hermes/displayStatus';
import StatusIndicator from './StatusIndicator';

// The clock is intentionally below the transcript, session list and composer.
// Streaming and screen reader announcements should never be driven by a timer.
function RunClock({ startedAt, lastProgressAt }) {
  const [now, setNow] = useState(startedAt);
  useEffect(() => {
    let timer;
    function sync() {
      clearInterval(timer);
      if (document.hidden) return;
      setNow(Date.now());
      timer = setInterval(() => setNow(Date.now()), 1000);
    }
    sync();
    document.addEventListener('visibilitychange', sync);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', sync);
    };
  }, []);
  const quiet =
    Number.isFinite(lastProgressAt) && now - lastProgressAt >= 30000;
  return (
    <span className="shrink-0 text-xs tabular-nums text-[var(--text-muted)]">
      {quiet && (
        <span title="No recent updates. The turn may still be running.">
          Quiet ·{' '}
        </span>
      )}
      {formatRunElapsed(startedAt, now)}
    </span>
  );
}

export default function RunActivity({ state, status }) {
  if (
    !state ||
    !status ||
    state.switching ||
    state.connectionState !== 'open' ||
    state.statusUncertain
  )
    return null;
  const timed = isRunStatusActive(state);
  if (!timed && status.tone !== 'working' && status.tone !== 'attention')
    return null;
  const { summary, steps } = selectRunActivity(state);
  const clock =
    timed && Number.isFinite(state.runStatus.startedAt) ? (
      <RunClock key={state.runStatus.startedAt} {...state.runStatus} />
    ) : null;
  const line = (
    <>
      <StatusIndicator status={status} />
      {summary && (
        <span
          className="min-w-0 flex-1 truncate text-xs text-[var(--text-secondary)]"
          title={summary}
        >
          {summary}
        </span>
      )}
      <span className="ml-auto flex shrink-0 items-center gap-1">
        {clock}
        {steps.length > 0 && (
          <ChevronRight size={14} className="group-open:rotate-90" />
        )}
      </span>
    </>
  );
  const lineClass =
    'flex min-h-8 min-w-0 items-center gap-2 rounded-md px-2 text-[var(--text-secondary)]';
  return (
    <div
      data-layout="chat-run-activity"
      className="mb-1 rounded-lg bg-[var(--bg-secondary)]"
    >
      {steps.length === 0 ? (
        <div className={lineClass}>{line}</div>
      ) : (
        <details className="group" key={state.activeTurnId || 'background'}>
          <summary
            className={
              lineClass +
              ' list-none cursor-pointer hover:bg-[var(--surface-container-high)] pointer-coarse:min-h-11 [&::-webkit-details-marker]:hidden'
            }
          >
            {line}
          </summary>
          <ol
            aria-label="Recent activity"
            className="space-y-1 px-2 pb-2 text-xs"
          >
            {steps.map((step, index) => (
              <li key={index} className="flex min-w-0 items-center gap-2">
                <span className="min-w-0 flex-1 truncate" title={step.name}>
                  {step.name}
                </span>
                {step.progress && (
                  <span
                    className="max-w-[35%] truncate tabular-nums"
                    title={step.progress}
                  >
                    {step.progress}
                  </span>
                )}
                <StatusIndicator status={step.status} />
                {step.duration && (
                  <span className="tabular-nums text-[var(--text-muted)]">
                    {step.duration}
                  </span>
                )}
              </li>
            ))}
          </ol>
        </details>
      )}
    </div>
  );
}
