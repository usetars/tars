'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { LogIn, Plus, RefreshCw, RotateCcw, Settings, Trash2, TriangleAlert, X } from 'lucide-react';
import { Button, DialogShell, LoadingPanel } from '@/components/ui';
import { askHermes, hostOf, troubleTitle, type HermesTrouble } from '@/components/KanbanBoard/hermes-error';
import { CloseButton } from '@/components/SidePanel';
import { countWords, RunsPanel, usePastRuns } from '@/components/Schedules/RunsPanel';
import { ScheduleDialog } from '@/components/Schedules/ScheduleDialog';
import { GhostRows, ScheduleRow, type ScheduleAct } from '@/components/Schedules/ScheduleRow';
import { clockOf } from '@/lib/traces-format';
import { jobName, jobsOf, jobState, schedulesLine, type CronJob } from './job-words';

/**
 * Hermes's schedules (chapter 10 of design/b/schedules.pen). Tars does not own a scheduler: the schedules, their hours and
 * their runs live in the gateway, and this page drives them over its API.
 */

const SETTINGS = '/settings?section=hermes';
const POLL_MS = 15_000;
const ICON = 'w-3.5 h-3.5';

/** The time, moved on every second while something runs, else with each reading. */
function useNow(every: number): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), every);
    return () => clearInterval(id);
  }, [every]);
  return now;
}

/** What is open over the page. */
type Open =
  | { kind: 'menu' | 'runs' | 'delete' | 'edit'; id: string; job: CronJob }
  | { kind: 'new'; from?: CronJob };

export default function CronsPage() {
  const router = useRouter();
  const [jobs, setJobs] = useState<CronJob[] | null>(null);
  const [readAt, setReadAt] = useState<number | null>(null);
  const [trouble, setTrouble] = useState<(HermesTrouble & { at: number }) | null>(null);
  const [host, setHost] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  /** Why Hermes refused what was last asked of a schedule. */
  const [refusal, setRefusal] = useState<string | null>(null);
  const [open, setOpen] = useState<Open | null>(null);
  const reading = useRef(0);

  const load = useCallback(async () => {
    const turn = ++reading.current;
    const reply = await askHermes(() => window.electronAPI?.hermes?.crons());
    // An older reading that comes late does not undo a newer one.
    if (turn !== reading.current) return;
    if (!reply.ok) {
      setTrouble({ ...reply.trouble, at: Date.now() });
      setRefusal(null);
      return;
    }
    setTrouble(null);
    setJobs(jobsOf(reply.answer.jobs));
    setReadAt(Date.now());
  }, []);

  useEffect(() => {
    void load();
    void window.electronAPI?.hermes?.getConnection().then(({ baseUrl }) => setHost(hostOf(baseUrl)), () => {});
  }, [load]);

  // While the window is visible: Hermes announces nothing of its schedules.
  useEffect(() => {
    const tick = () => { if (document.visibilityState === 'visible') void load(); };
    const id = setInterval(tick, POLL_MS);
    document.addEventListener('visibilitychange', tick);
    return () => { clearInterval(id); document.removeEventListener('visibilitychange', tick); };
  }, [load]);

  const now = useNow(jobs?.some(job => jobState(job) === 'running') ? 1000 : POLL_MS);
  const close = useCallback(() => setOpen(null), []);

  // The schedule something is open on, as it was last read.
  const about = open && open.kind !== 'new' ? jobs?.find(job => job.id === open.id) ?? open.job : null;
  const past = usePastRuns(open?.kind === 'edit' ? null : about);

  const ask = async (job: CronJob, what: 'pause' | 'resume' | 'trigger' | 'delete') => {
    setBusyId(job.id);
    setRefusal(null);
    const hermes = window.electronAPI?.hermes;
    const reply = await askHermes<{ success: boolean; error?: string; needsSignIn?: boolean }>(() => (what === 'delete'
      ? hermes?.cronDelete({ jobId: job.id, profile: job.profile })
      : hermes?.cronAction({ action: what, jobId: job.id, profile: job.profile })));
    if (!reply.ok && reply.trouble.kind === 'refused') setRefusal(reply.trouble.words);
    // Any other trouble is the page's own, and the reading says it.
    await load();
    setBusyId(null);
  };

  const act = (job: CronJob) => (what: ScheduleAct) => {
    if (what === 'duplicate') setOpen({ kind: 'new', from: job });
    else if (what === 'edit' || what === 'runs' || what === 'delete') setOpen({ kind: what, id: job.id, job });
    else void ask(job, what);
  };

  const shut = trouble?.kind === 'absent' || trouble?.kind === 'signed-out';
  const rows = shut ? null : jobs;
  const line = !rows ? 'Hermes' : trouble && readAt ? `${rows.length} schedule${rows.length === 1 ? '' : 's'} · read at ${clockOf(readAt)}` : schedulesLine(rows);
  const where = trouble && [host, trouble.kind === 'silent' ? trouble.words : '', clockOf(trouble.at)].filter(Boolean).join(' · ');
  const count = about ? countWords(about, past) : '';

  return (
    <div data-schedules className="-mx-[26px] -my-[22px] h-[calc(100vh-var(--band,0px))] overflow-y-auto overflow-x-hidden">
      <div className="min-h-full flex flex-col gap-6 pt-10 pb-8 pl-14 pr-16 max-[1199px]:px-6">
        <header className="shrink-0 flex flex-wrap items-end gap-3">
          <div className="flex-1 min-w-0 flex flex-col gap-1.5">
            <p data-schedules-line className="truncate font-mono text-[12px] leading-[1.45] text-text-muted">{line}</p>
            <h1 className="text-[44px] leading-[1.1] font-semibold tracking-[-0.02em] text-foreground">Schedules</h1>
          </div>
          {rows && !trouble && <Button onClick={() => void load()}><RefreshCw aria-hidden className={ICON} />Refresh</Button>}
          {!shut && (
            <Button variant={trouble ? 'secondary' : 'primary'} disabled={!!trouble} onClick={() => setOpen({ kind: 'new' })}>
              <Plus aria-hidden className={ICON} />New schedule
            </Button>
          )}
        </header>

        {trouble && !shut && (
          <Band title={troubleTitle(trouble)} detail={where}>
            <Button size="sm" onClick={() => router.push(SETTINGS)}><Settings aria-hidden className={ICON} />Open Hermes settings</Button>
            <Button size="sm" variant="primary" onClick={() => void load()}><RotateCcw aria-hidden className={ICON} />Retry</Button>
          </Band>
        )}
        {refusal && !trouble && (
          <Band title={refusal}>
            <Button size="icon" variant="ghost" aria-label="Close" onClick={() => setRefusal(null)}><X aria-hidden className="w-4 h-4" /></Button>
          </Band>
        )}

        {trouble?.kind === 'absent' && (
          <section data-hermes-notice className="flex flex-col items-start gap-3.5 p-6 bg-card border border-border">
            <h2 className="text-[20px] leading-[1.25] font-semibold text-foreground">{troubleTitle(trouble)}</h2>
            <Button variant="primary" onClick={() => router.push(SETTINGS)}><Settings aria-hidden className={ICON} />Set up Hermes</Button>
          </section>
        )}
        {trouble?.kind === 'signed-out' && (
          <section data-hermes-notice role="alert" className="flex flex-col items-start gap-3.5 p-6 border border-danger">
            <h2 className="flex items-center gap-2.5 text-[20px] leading-[1.25] font-semibold text-foreground">
              <TriangleAlert aria-hidden className="w-[18px] h-[18px] shrink-0 text-danger" />{troubleTitle(trouble)}
            </h2>
            <p className="font-mono text-[12px] text-text-muted">{where}</p>
            <Button variant="primary" onClick={() => router.push(SETTINGS)}><LogIn aria-hidden className={ICON} />Sign in to Hermes</Button>
          </section>
        )}

        {!rows && !trouble && <div className="flex-1"><LoadingPanel what="Reading the schedules" /></div>}
        {rows?.length === 0 && !trouble && <GhostRows />}
        {rows && rows.length > 0 && (
          <ul aria-label="Schedules">
            {rows.map(job => (
              <ScheduleRow
                key={job.id}
                job={job}
                now={now}
                greyed={!!trouble || busyId === job.id}
                open={open?.kind === 'runs' && open.id === job.id}
                menu={open?.kind === 'menu' && open.id === job.id}
                runs={about?.id === job.id ? count : ''}
                onMenu={next => setOpen(next ? { kind: 'menu', id: job.id, job } : null)}
                onAct={act(job)}
              />
            ))}
          </ul>
        )}
      </div>

      {open?.kind === 'runs' && about && (
        <RunsPanel
          key={about.id}
          job={about}
          past={past}
          now={now}
          canRun={!trouble && busyId !== about.id && jobState(about) !== 'running'}
          onRun={() => void ask(about, 'trigger')}
          onClose={close}
        />
      )}
      {(open?.kind === 'new' || open?.kind === 'edit') && (
        <ScheduleDialog
          job={open.kind === 'edit' ? open.job : null}
          from={open.kind === 'new' ? open.from : undefined}
          onClose={close}
          onSaved={problem => { close(); setRefusal(problem ?? null); void load(); }}
        />
      )}
      {open?.kind === 'delete' && about && (
        <DialogShell
          onClose={close}
          title={`Delete ${jobName(about)}?`}
          headerRight={<CloseButton onClick={close} />}
          footerRight={
            <>
              <Button size="lg" onClick={close}>Cancel</Button>
              <Button size="lg" variant="danger" onClick={() => { close(); void ask(about, 'delete'); }}><Trash2 aria-hidden className="w-4 h-4" />Delete</Button>
            </>
          }
        >
          <p className="text-[15px] leading-[1.45] text-text-secondary">{deleteWords(count)}</p>
        </DialogShell>
      )}
    </div>
  );
}

/** What goes with a deleted schedule; its runs left out while Hermes has not said how many. */
function deleteWords(count: string): string {
  if (!count || count === '0') return 'Hermes stops running it.';
  return `Hermes stops running it. Its ${count} past run${count === '1' ? ' goes' : 's go'} with it.`;
}

/** What went wrong over the rows, which stay (10.05). */
function Band({ title, detail, children }: { title: string; detail?: string | null; children: React.ReactNode }) {
  return (
    <div role="alert" className="shrink-0 flex items-center gap-2.5 py-2.5 border-y border-danger">
      <TriangleAlert aria-hidden className="w-4 h-4 shrink-0 text-danger" />
      <div className="flex-1 min-w-0 flex flex-col gap-0.5">
        <p className="text-[14.5px] leading-[1.35] font-medium text-foreground [overflow-wrap:anywhere]">{title}</p>
        {detail && <p className="truncate font-mono text-[12px] text-text-muted">{detail}</p>}
      </div>
      {children}
    </div>
  );
}
