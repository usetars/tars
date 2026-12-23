'use client';

import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ArrowLeft, ArrowRight, Check, CircleCheck, CircleX, FolderOpen, History, Loader, Search, X } from 'lucide-react';
import { ClaudeAccountLoginModal } from '@/components/Settings/ClaudeAccountLoginModal';
import { Button, Input } from '@/components/ui';
import { useElectronTeamTemplates } from '@/hooks/useElectronTeamTemplates';
import { tildePath } from '@/lib/display-path';
import {
  addedSummary, addLabel, conversationsApi, foundProjects, middleCut, pickedLine, projectCount, readingLine, refusalWord,
  rowsBelow, sourceChips, takeUpAccounts, takeUpBatches, unreadLine, waitingAccount,
  type ConversationSource, type ConversationsApi, type ConversationsProgress, type FoundProject, type RecentConversation, type Refusal, type Source, type TakeUpResult,
} from '@/lib/first-project';
import { ipcReason } from '@/lib/ipc-error';
import { agentLine } from '@/lib/sidebar-rows';
import { onStartingTeam, type Starting } from '@/lib/starting-cli';

/** The rows a list shows before the rest scrolls (10 in `A6`): past it, Untick all and the filter take the sources' place. */
const MANY = 10;
const ROW = 'h-10 min-[1600px]:h-[50px] min-[2560px]:h-[58px] shrink-0 flex items-center gap-3 px-3.5';
const NAME = 'w-[220px] min-[1600px]:w-[300px] shrink-0 truncate text-left text-[14.5px] font-medium text-foreground';
const MONO = 'font-mono text-[12.5px]';

/** The listing: main's sources as they are read, and what they hold. `again` reads them once more. */
function useRecentConversations(api: ConversationsApi) {
  const [round, setRound] = useState(0);
  const [reading, setReading] = useState(true);
  const [progress, setProgress] = useState<Source[]>([]);
  const [sources, setSources] = useState<ConversationSource[]>([]);
  const [conversations, setConversations] = useState<RecentConversation[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    const off = api.onProgress((event: ConversationsProgress) => {
      if (!live) return;
      const label = event.label ?? (event.key.startsWith('claude') ? 'Claude Code' : event.key === 'codex' ? 'Codex' : null);
      if (label) setProgress(all => [...all.filter(s => s.key !== event.key), { key: event.key, label, state: event.state }]);
      const found = event.conversations;
      if (found) setConversations(all => [...all.filter(c => !found.some(f => f.key === c.key)), ...found]);
    });
    api.listRecent({ days: 30 }).then(answer => {
      if (!live) return;
      setSources(answer.sources);
      setConversations(answer.conversations);
      setError(null);
      setReading(false);
    }, (err: unknown) => {
      if (!live) return;
      setError(ipcReason(err, 'Tars could not read them.'));
      setReading(false);
    });
    return () => { live = false; off(); };
  }, [api, round]);

  const again = () => { setProgress([]); setReading(true); setRound(n => n + 1); };
  return { reading, sources, chips: reading ? progress.filter(s => s.state !== 'absent') : sourceChips(sources), conversations, error, again };
}

/**
 * The first project, on one screen (3.0.0, BAC-715; frames `A1` to `A7 · First project` of design/b/first-launch.pen):
 * Tars reads the last 30 days of conversations on its own, shows the folders they were in, every one ticked, and one
 * click adds them. Each gets the default team's orchestrator, and one agent per conversation, asleep on it.
 *
 * A step of the setup assistant (components/SetupAssistant), whose left panel and step count (`kicker`) are around it.
 * `folders`: the projects added to Tars before, found or not. `taken`: the ones that already have agents, left out, and
 * with one of them the step can be passed without adding any. `starting`: the program its orchestrators run on.
 */
export function FirstProject({ api, kicker, starting, folders, taken: takenNow, onBack, onAdded, onContinue }: {
  api: ConversationsApi; kicker: string; starting: Starting; folders: readonly string[]; taken: readonly string[]; onBack: () => void; onAdded: () => void; onContinue: () => void;
}) {
  const { reading, sources, chips, conversations, error, again } = useRecentConversations(api);
  const { teams, error: teamError } = useElectronTeamTemplates();
  const team = teams[0] && !starting.pending ? onStartingTeam(teams[0], starting.run) : undefined;
  const lead = team?.members.find(m => m.role === 'orchestrator');
  // As the step opened: the agents it makes must not empty its own list while it works.
  const [taken] = useState(takenNow);
  const [chosen, setChosen] = useState<string[]>([]);
  const [unticked, setUnticked] = useState<ReadonlySet<string>>(new Set());
  const [filter, setFilter] = useState('');
  const [signingIn, setSigningIn] = useState(false);
  const [adding, setAdding] = useState(false);
  const [added, setAdded] = useState<ReturnType<typeof addedSummary> | null>(null);
  const [refused, setRefused] = useState<Refusal[]>([]);
  const [notChosen, setNotChosen] = useState<string | null>(null);

  const projects = foundProjects(conversations, [...chosen, ...folders]).filter(p => !taken.includes(p.folder));
  const picked = projects.filter(p => !unticked.has(p.folder));
  const many = projects.length > MANY;
  const word = filter.trim().toLowerCase();
  const rows = many && word ? projects.filter(p => p.folder.toLowerCase().includes(word)) : projects;
  const unread = reading ? null : error ? 'Your conversations could not be read' : unreadLine(sources);
  const waiting = reading ? null : waitingAccount(conversations);

  const toggle = (folder: string) => setUnticked(all => {
    const next = new Set(all);
    if (!next.delete(folder)) next.add(folder);
    return next;
  });

  const chooseFolder = async () => {
    try {
      const folder = await window.electronAPI?.dialog.openFolder();
      if (!folder) return;
      setNotChosen(null);
      setChosen(all => all.includes(folder) ? all : [...all, folder]);
      setUnticked(all => new Set([...all].filter(f => f !== folder)));
    } catch (err) {
      setNotChosen(ipcReason(err, 'The folder could not be chosen.'));
    }
  };

  const add = async () => {
    if (!lead) return;
    setAdding(true);
    setRefused([]);
    setNotChosen(null);
    const out: Refusal[] = [];
    const leaderless: Refusal[] = [];
    const results: TakeUpResult[] = [];
    for (const { folder } of picked) {
      try {
        const answer = await window.electronAPI?.fs.addCustomProject(folder);
        if (!answer?.success) { out.push({ folder, error: answer?.error ?? 'Tars gave no reason.' }); continue; }
      } catch (err) {
        out.push({ folder, error: ipcReason(err, 'Tars gave no reason.') });
        continue;
      }
      try {
        const made = await window.electronAPI?.teams?.deploy({ projectPath: folder, members: [lead], startOnDeploy: false, signedOutOk: true });
        if (!made?.success) leaderless.push({ folder, error: made?.error ?? 'Tars gave no reason.' });
      } catch (err) {
        leaderless.push({ folder, error: ipcReason(err, 'Tars gave no reason.') });
      }
    }
    const kept = picked.filter(p => !out.some(r => r.folder === p.folder));
    const keys = kept.flatMap(p => p.keys);
    const accounts = takeUpAccounts(conversations, keys);
    for (const batch of takeUpBatches(keys)) {
      try {
        results.push(...(await api.takeUp({ keys: batch, accounts })).results);
      } catch (err) {
        const reason = ipcReason(err, 'Tars gave no reason.');
        results.push(...batch.map(key => ({ key, success: false as const, code: 'failed' as const, error: reason })));
      }
    }
    // Refused every one: the list stays, each row with its reason.
    setRefused(out);
    if (kept.length) {
      setAdded(addedSummary(picked, results, out, leaderless));
      onAdded();
    }
    setAdding(false);
  };

  return (
    <section
      role="region" aria-label="First project"
      className="h-full overflow-y-auto flex flex-col gap-2 px-14 pt-10 pb-7 min-[1600px]:gap-3 min-[1600px]:px-20 min-[1600px]:pt-[72px] min-[1600px]:pb-10 min-[2560px]:gap-3.5 min-[2560px]:px-[140px] min-[2560px]:pt-[120px] min-[2560px]:pb-16"
    >
      <p className="font-mono text-[12px] text-text-muted whitespace-pre">{kicker}</p>
      <h2 className="text-[28px] min-[1600px]:text-[36px] min-[2560px]:text-[44px] leading-[1.2] font-semibold tracking-[-1px] text-foreground">Your projects</h2>
      {added ? (
        <>
          <p role="status" className="font-mono text-[13.5px] text-text-secondary">{added.line}</p>
          <ul className="pt-3 flex flex-col">
            {added.rows.map(row => (
              <li key={row.folder} data-added={row.refused ? undefined : row.folder} data-refused={row.refused ? row.folder : undefined} className={`${ROW} border-b border-border`}>
                {row.refused ? <CircleX aria-label="not added" className="w-4 h-4 shrink-0 text-danger" /> : <CircleCheck aria-hidden className="w-4 h-4 shrink-0 text-success" />}
                <Folder folder={row.folder} name={row.name} count={row.word} why={row.why} tone={row.refused ? 'text-danger' : row.partial ? 'text-warning' : undefined} />
              </li>
            ))}
          </ul>
          <Footer><Button variant="primary" onClick={onContinue}><ArrowRight className="w-[15px] h-[15px]" />Continue</Button></Footer>
        </>
      ) : (
        <>
          <div className="h-3 shrink-0" />
          {notChosen && <Box><p role="alert" className="min-w-0 text-sm font-medium text-danger">{notChosen}</p></Box>}
          {unread && (
            <Box action={<Button size="sm" onClick={again}>Try again</Button>}>
              <p role="alert" title={error ?? (sources.map(s => s.error).filter(Boolean).join('\n') || undefined)} className="min-w-0 text-sm font-medium text-danger">{unread}</p>
            </Box>
          )}
          {waiting && (
            <Box action={<Button size="sm" onClick={() => setSigningIn(true)}>Sign in</Button>}>
              <p className="min-w-0 text-sm font-medium text-foreground">{waiting}</p>
            </Box>
          )}
          {!many && chips.length > 0 && (
            <ul aria-label="Read" className="flex flex-wrap items-center gap-1.5">
              {chips.map(s => (
                <li key={s.key} data-source={s.key} data-state={s.state} className="h-[26px] flex items-center gap-1.5 px-2 border border-border font-mono text-[12px] text-text-secondary">
                  {s.state === 'reading' ? <Loader aria-hidden className="w-[13px] h-[13px] animate-spin text-accent" />
                    : s.state === 'unreadable' ? <CircleX aria-label="not read" className="w-[13px] h-[13px] text-danger" />
                      : <CircleCheck aria-hidden className="w-[13px] h-[13px] text-success" />}
                  {s.label}
                </li>
              ))}
            </ul>
          )}
          {!reading && projects.length > 0 && (
            <div className="min-h-8 shrink-0 flex items-center gap-2">
              <p className={`flex-1 min-w-0 ${MONO} text-text-muted`}>{pickedLine(projects.length, picked.length)}</p>
              {many && (
                <>
                  <Button size="sm" variant="ghost" disabled={adding} onClick={() => setUnticked(picked.length ? new Set(projects.map(p => p.folder)) : new Set())}>
                    {picked.length ? 'Untick all' : 'Tick all'}
                  </Button>
                  <div className="relative w-[200px] shrink-0">
                    <Search aria-hidden className="absolute left-0 top-[9px] w-3.5 h-3.5 text-text-muted" />
                    <Input compact aria-label="Filter the projects" placeholder="Filter" value={filter} onChange={e => setFilter(e.target.value)} className="pl-[22px]! pr-6! text-[13.5px]!" />
                    {filter && (
                      <button type="button" aria-label="Clear the filter" onClick={() => setFilter('')} className="absolute right-0 top-0 h-8 w-6 flex items-center justify-end text-text-secondary hover:text-foreground">
                        <X className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </>
              )}
            </div>
          )}
          {!reading && many && rows.length === 0 && <p role="status" className={`${ROW} ${MONO} border-y border-border text-text-muted`}>Nothing found</p>}
          {rows.length > 0 && <Projects rows={rows} unticked={unticked} refused={refused} onToggle={toggle} disabled={adding} />}
          {reading && (
            <p role="status" className={`${ROW} ${MONO} text-text-muted`}>
              <Loader aria-hidden className="w-[15px] h-[15px] animate-spin text-accent" />
              {chips.some(s => s.state === 'reading') ? readingLine(chips) : 'reading'}
            </p>
          )}
          {!reading && projects.length === 0 && !unread && taken.length === 0 && (
            <div className="flex flex-col items-start gap-3.5 p-6 border border-border">
              <History aria-hidden className="w-[22px] h-[22px] text-text-muted" />
              <p className="text-base font-semibold text-foreground">No conversation in the last 30 days</p>
              <Button variant="primary" onClick={() => { void chooseFolder(); }}><FolderOpen className="w-[15px] h-[15px]" />Choose a folder</Button>
            </div>
          )}
          {/* A15: every project found has its agents already. */}
          {!reading && projects.length === 0 && !unread && taken.length > 0 && (
            <p role="status" className="text-base font-semibold text-foreground">No other project in the last 30 days</p>
          )}
          {!reading && projects.length > 0 && (
            <div data-orchestrator className={`${ROW} justify-between border border-border`}>
              <span className="text-sm text-foreground">Orchestrator</span>
              <span className={`min-w-0 truncate ${MONO} ${teamError ? 'text-danger' : 'text-text-secondary'}`}>{lead ? agentLine(lead) : teamError ?? ''}</span>
            </div>
          )}
          {!reading && (projects.length > 0 || unread || taken.length > 0) && (
            <Button size="sm" variant="ghost" disabled={adding} className="self-start text-text-secondary" onClick={() => { void chooseFolder(); }}>
              <FolderOpen className="w-[15px] h-[15px]" />{projects.length ? 'Choose another folder' : 'Choose a folder'}
            </Button>
          )}
          <Footer back={<Button disabled={adding} onClick={onBack}><ArrowLeft className="w-[15px] h-[15px]" />Back</Button>}>
            {taken.length > 0 && (
              <Button variant={projects.length ? 'secondary' : 'primary'} disabled={adding} onClick={onContinue}><ArrowRight className="w-[15px] h-[15px]" />Continue</Button>
            )}
            {(taken.length === 0 || projects.length > 0) && (
              <Button variant="primary" disabled={reading || picked.length === 0 || !lead} busy={adding} busyLabel="Adding" onClick={() => { void add(); }}>
                <ArrowRight className="w-[15px] h-[15px]" />{!reading && projects.length === 0 ? 'Continue' : addLabel(picked.length, reading)}
              </Button>
            )}
          </Footer>
        </>
      )}
      {signingIn && <ClaudeAccountLoginModal onClose={() => { setSigningIn(false); again(); }} />}
    </section>
  );
}

/** The folders, ten at most in sight, and how many lie under the last one. */
function Projects({ rows, unticked, refused, onToggle, disabled }: {
  rows: FoundProject[]; unticked: ReadonlySet<string>; refused: readonly Refusal[]; onToggle: (folder: string) => void; disabled: boolean;
}) {
  const list = useRef<HTMLUListElement>(null);
  const [below, setBelow] = useState(0);
  const total = rows.length;
  useEffect(() => {
    const el = list.current;
    if (!el) return;
    const measure = () => setBelow(rowsBelow({ rows: total, rowHeight: el.scrollHeight / total, scrollTop: el.scrollTop, height: el.clientHeight }));
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    el.addEventListener('scroll', measure, { passive: true });
    return () => { observer.disconnect(); el.removeEventListener('scroll', measure); };
  }, [total]);

  return (
    <>
      <ul ref={list} aria-label="Projects" className="shrink-0 max-h-[280px] min-[1600px]:max-h-[500px] min-[2560px]:max-h-[580px] overflow-y-auto">
        {rows.map(p => {
          const ticked = !unticked.has(p.folder);
          const no = refused.find(r => r.folder === p.folder);
          return (
            <li key={p.folder}>
              <button
                type="button" role="checkbox" aria-checked={ticked} aria-label={[p.name, tildePath(p.folder), no && refusalWord(no.error)].filter(Boolean).join(', ')} disabled={disabled}
                data-project={p.folder} data-refused={no ? p.folder : undefined} onClick={() => onToggle(p.folder)}
                className={`w-full ${ROW} border-b border-border hover:bg-secondary disabled:cursor-not-allowed`}
              >
                <span className={`w-[18px] h-[18px] shrink-0 flex items-center justify-center border ${ticked ? 'bg-primary border-primary' : 'border-border-accent'}`}>
                  {ticked && <Check aria-hidden className="w-3 h-3 text-primary-foreground" />}
                </span>
                <Folder folder={p.folder} name={p.name} count={no ? refusalWord(no.error) : projectCount(p)} why={no?.error} tone={no && 'text-danger'} />
              </button>
            </li>
          );
        })}
      </ul>
      {below > 0 && <p data-below className={`${MONO} text-text-muted`}>{below} more</p>}
    </>
  );
}

function Folder({ folder, name, count, why, tone = 'text-text-secondary' }: { folder: string; name: string; count: string; why?: string; tone?: string }) {
  return (
    <>
      <span title={name} className={NAME}>{name}</span>
      <span title={folder} className={`flex-1 min-w-0 truncate text-left ${MONO} text-text-muted`}>{middleCut(tildePath(folder), 37)}</span>
      <span title={why || undefined} className={`shrink-0 ${MONO} ${tone}`}>{count}</span>
    </>
  );
}

function Box({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return <div className="shrink-0 flex items-center justify-between gap-3 py-4 border-y border-border">{children}{action}</div>;
}

/** A step's buttons, at the bottom of its page. */
export function Footer({ back, children }: { back?: ReactNode; children: ReactNode }) {
  return (
    <div className="mt-auto pt-3 shrink-0">
      <div className="flex items-center gap-2.5 pt-4 border-t border-border">{back}<span className="flex-1" />{children}</div>
    </div>
  );
}
