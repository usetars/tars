'use client';

import { useRef } from 'react';
import { CalendarClock, CircleUser, Copy, Ellipsis, History, Pause, Pencil, Play, Trash2 } from 'lucide-react';
import { Button, Menu, MenuItem, MenuRule, StatusSquare } from '@/components/ui';
import { jobName, jobState, lastWords, nextWords, tookWords, type CronJob } from '@/app/crons/job-words';
import { scheduleWords } from '@/app/crons/schedule-choice';

const ICON = 'w-[15px] h-[15px] shrink-0';

export type ScheduleAct = 'edit' | 'pause' | 'resume' | 'trigger' | 'runs' | 'duplicate' | 'delete';

/** One schedule: what it is, when it runs, how its last run went, and what can be done (10.01, 10.06, 10.07 and 10.21). */
export function ScheduleRow({ job, now, greyed, open, menu, runs, onMenu, onAct }: {
  job: CronJob;
  now: Date;
  /** Hermes does not answer, or is at work on this one. */
  greyed: boolean;
  /** Its past runs are open. */
  open: boolean;
  /** Its menu is. */
  menu: boolean;
  /** How many past runs, for the menu; empty while unknown. */
  runs: string;
  onMenu: (open: boolean) => void;
  onAct: (act: ScheduleAct) => void;
}) {
  const dots = useRef<HTMLButtonElement>(null);
  const name = jobName(job);
  const state = jobState(job);
  const last = lastWords(job, now);
  const next = nextWords(job, now);
  const profile = job.profile_name || job.profile;
  const prompt = job.prompt || job.command;
  const running = state === 'running' && job.running_since ? ` · ${tookWords(Math.max(0, now.getTime() - Date.parse(job.running_since)))}` : '';
  const act = (what: ScheduleAct) => () => { onMenu(false); onAct(what); };
  return (
    <li data-schedule={job.id} className={`-mx-3 px-3 h-24 flex items-center gap-3.5 border-b border-border ${open ? 'bg-secondary' : ''}`}>
      <CalendarClock aria-hidden className="w-[18px] h-[18px] shrink-0 text-text-muted" />
      <div className="flex-1 min-w-0 flex flex-col gap-[5px]">
        <div className="flex items-center gap-2.5 min-w-0">
          <h2 className="truncate text-[15.5px] leading-[1.3] font-medium text-foreground" title={name}>{name}</h2>
          {profile && (
            <span className="shrink-0 h-[22px] px-2 flex items-center gap-[5px] border border-border font-mono text-[11.5px] text-text-secondary">
              <CircleUser aria-hidden className="w-[13px] h-[13px]" />{profile}
            </span>
          )}
        </div>
        <p className="truncate font-mono text-[12px] leading-[1.4] text-text-muted">
          {[scheduleWords(job), next].filter(Boolean).join(' · ')}
          {last && <>{' · '}<span className={last.failed ? 'text-danger' : ''}>{last.words}</span></>}
        </p>
        {prompt && <p className="truncate text-[13.5px] leading-[1.35] text-text-secondary">{prompt}</p>}
      </div>
      <div className="shrink-0 flex items-center gap-3">
        <span data-schedule-state={state} className={`flex items-center gap-[7px] font-mono text-[11.5px] ${state === 'paused' ? 'text-text-muted' : 'text-status-running'}`}>
          <StatusSquare tone={state === 'paused' ? 'idle' : 'running'} />{state}{running}
        </span>
        <Button size="sm" onClick={() => onAct('trigger')} disabled={greyed || state === 'running'}><Play aria-hidden className="w-3.5 h-3.5" />Run now</Button>
        <button
          ref={dots}
          type="button"
          aria-label={`More about ${name}`}
          aria-haspopup="menu"
          aria-expanded={menu}
          disabled={greyed}
          onClick={() => onMenu(!menu)}
          className={`w-8 h-8 flex items-center justify-center cursor-pointer transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${menu || open ? 'bg-accent-dim text-accent-ink' : 'text-text-secondary hover:text-foreground hover:bg-secondary'}`}
        >
          <Ellipsis aria-hidden className="w-4 h-4" />
        </button>
        {menu && (
          <Menu anchor={dots} label={name} align="right" width={260} onClose={() => onMenu(false)}>
            <MenuItem icon={<Pencil aria-hidden className={ICON} />} onClick={act('edit')}>Edit</MenuItem>
            {state === 'paused'
              ? <MenuItem icon={<Play aria-hidden className={ICON} />} onClick={act('resume')}>Resume</MenuItem>
              : <MenuItem icon={<Pause aria-hidden className={ICON} />} onClick={act('pause')}>Pause</MenuItem>}
            <MenuItem icon={<History aria-hidden className={ICON} />} trailing={runs && <span className="shrink-0 font-mono text-[11.5px] text-text-muted">{runs}</span>} onClick={act('runs')}>Past runs</MenuItem>
            <MenuItem icon={<Copy aria-hidden className={ICON} />} onClick={act('duplicate')}>Duplicate</MenuItem>
            <MenuRule />
            <MenuItem danger icon={<Trash2 aria-hidden className={ICON} />} onClick={act('delete')}>Delete</MenuItem>
          </Menu>
        )}
      </div>
    </li>
  );
}

const GHOSTS = [['Nightly audit', 'every day at 03:00'], ['Triage sweep', 'every 30 minutes'], ['Release notes', 'Mondays at 09:00']];

/** What the page will look like, while it holds nothing (10.08): drawn, and read out as nothing. */
export function GhostRows() {
  return (
    <div aria-hidden>
      {GHOSTS.map(([name, when]) => (
        <div key={name} className="h-24 px-3 flex items-center gap-3.5 border-b border-border opacity-60 text-border-accent">
          <CalendarClock className="w-[18px] h-[18px] shrink-0" />
          <div className="flex flex-col gap-1.5">
            <p className="text-[15.5px] leading-[1.3] font-medium">{name}</p>
            <p className="font-mono text-[12px] leading-[1.4]">{when}</p>
          </div>
        </div>
      ))}
    </div>
  );
}
