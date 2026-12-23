'use client';

import { useEffect, useState } from 'react';
import { Play } from 'lucide-react';
import { BrandSpinner, Button, SegmentedControl, StatusSquare } from '@/components/ui';
import { askHermes, troubleTitle } from '@/components/KanbanBoard/hermes-error';
import { jobName, runFailed, runState, runText, runTook, runWhen, type CronJob } from '@/app/crons/job-words';
import { scheduleWords } from '@/app/crons/schedule-choice';
import type { HermesCronRun } from '@/types/electron';
import { CloseButton } from './ScheduleDialog';

/** Hermes answers no more than this. */
const MOST = 100;
/** How many the panel opens on. */
const FIRST = 5;

/** The past runs of one schedule: `runs` once Hermes gave them, `problem` when it did not. */
export interface PastRuns { runs?: HermesCronRun[]; problem?: string }

/** Reads them when a schedule is asked about, and again after each of its runs. Null while nothing is asked or known. */
export function usePastRuns(job: CronJob | null): PastRuns | null {
  const [read, setRead] = useState<(PastRuns & { id: string }) | null>(null);
  const { id, profile, last_run_at: last, running_since: running } = job ?? {};
  useEffect(() => {
    if (!id) return;
    let live = true;
    void askHermes(() => window.electronAPI?.hermes?.cronRuns?.({ jobId: id, profile, limit: MOST })).then(reply => {
      if (live) setRead(reply.ok ? { id, runs: reply.answer.runs } : { id, problem: reply.trouble.words || troubleTitle(reply.trouble) });
    });
    return () => { live = false; };
  }, [id, profile, last, running]);
  return read && read.id === id ? read : null;
}

/** `12`, or `100+` when Hermes may hold more than it answers; empty while unknown. */
export function countWords(job: CronJob, past: PastRuns | null): string {
  const count = job.runs_total ?? past?.runs?.length;
  if (count === undefined) return '';
  return job.runs_total === undefined && count >= MOST ? `${MOST}+` : String(count);
}

/** What is over the page and takes Escape for itself. */
const OVER = '[role="dialog"], [role="menu"], [role="listbox"]';

/**
 * A schedule's past runs, at the right and over the page (10.13 of design/b/schedules.pen): the newest first, the failed
 * ones apart, and Run now. Escape closes it, unless something is open over it.
 */
export function RunsPanel({ job, past, now, canRun, onRun, onClose }: {
  job: CronJob;
  past: PastRuns | null;
  now: Date;
  canRun: boolean;
  onRun: () => void;
  onClose: () => void;
}) {
  const [kept, setKept] = useState<'all' | 'failed'>('all');
  const [whole, setWhole] = useState(false);
  const runs = (past?.runs ?? []).filter(run => kept === 'all' || runFailed(run));
  const shown = whole ? runs : runs.slice(0, FIRST);
  const count = countWords(job, past);
  const line = [scheduleWords(job), job.profile_name || job.profile, count && `${count} run${count === '1' ? '' : 's'}`].filter(Boolean).join(' · ');

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector(OVER)) return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <aside
      aria-label={jobName(job)}
      className="window-no-drag fixed z-30 right-0 bottom-0 top-[var(--band,0px)] w-[620px] max-[1499px]:w-[520px] max-[899px]:w-full bg-card border-l border-border-accent flex flex-col gap-3.5 px-8 pb-6 pt-[max(2rem,calc(env(titlebar-area-height,0px)+0.5rem))] overflow-y-auto motion-safe:animate-[detail-in_160ms_ease-out]"
    >
      <div className="shrink-0 flex items-start gap-3">
        <div className="flex-1 min-w-0">
          <h2 className="truncate text-[24px] leading-[1.2] font-semibold text-foreground" title={jobName(job)}>{jobName(job)}</h2>
          <p className="mt-1 truncate font-mono text-[12px] leading-[1.6] text-text-muted" title={line}>{line}</p>
        </div>
        <CloseButton onClick={onClose} />
      </div>
      <div className="shrink-0 flex items-center justify-between gap-2">
        <SegmentedControl
          ariaLabel="Runs"
          options={[{ value: 'all', label: 'All' }, { value: 'failed', label: 'Failed' }]}
          value={kept}
          onChange={next => { setKept(next); setWhole(false); }}
        />
        <Button size="sm" onClick={onRun} disabled={!canRun}><Play aria-hidden className="w-3.5 h-3.5" />Run now</Button>
      </div>
      {!past && <div className="flex justify-center py-10"><BrandSpinner label="Past runs" /></div>}
      {past?.problem && <p role="alert" className="text-[13.5px] text-text-secondary [overflow-wrap:anywhere]">{past.problem}</p>}
      <ul className="flex flex-col">
        {shown.map(run => {
          const text = runText(run);
          const tone = runFailed(run) ? 'error' : run.active || runState(run) === 'completed' ? 'running' : 'idle';
          return (
            <li key={run.id} data-run={run.id} className="py-3 flex flex-col gap-1.5 border-b border-border">
              <p className="flex items-center gap-2.5 font-mono text-[12px] text-text-muted">
                <StatusSquare tone={tone} />
                <span className="text-[12.5px] text-foreground">{runWhen(run, now)}</span>
                <span>{runTook(run, now)}</span>
              </p>
              {text && <p className="pl-[17px] text-[13.5px] leading-[1.45] text-text-secondary whitespace-pre-line [overflow-wrap:anywhere]">{text}</p>}
            </li>
          );
        })}
      </ul>
      {runs.length > shown.length && <Button size="sm" className="self-start" onClick={() => setWhole(true)}>{`Show ${runs.length - shown.length} more`}</Button>}
    </aside>
  );
}
