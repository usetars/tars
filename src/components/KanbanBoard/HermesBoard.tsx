'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { CloudOff, Columns3, Inbox, List, LogIn, Plug, Plus, RotateCcw, Settings, Unplug, X } from 'lucide-react';
import { Button, StatusSquare } from '@/components/ui';
import { useElectronAgents } from '@/hooks/useElectron';
import { clockOf } from '@/lib/traces-format';
import type { HermesBoardSummary } from '@/types/electron';
import {
  boardOf, countLine, filterTasks, holderKey, holderOf, KINDS, kindOf, plainWords, type Board, type HermesTask, type Kind,
} from './board-words';
import { BoardColumns, BoardSkeleton } from './BoardColumns';
import { FilterMenu } from './FilterMenu';
import { askHermes, hostOf, troubleTitle, type HermesTrouble } from './hermes-error';
import { NewTaskDialog } from './NewTaskDialog';
import { TaskList } from './TaskList';
import { TaskPanel } from './TaskPanel';

/**
 * The boards of the Hermes gateway (chapter 9 of design/b/kanban.pen). Hermes owns the cards, the workers and the runs;
 * the page shows them, moves them, and says which agent of Tars works on one. A card's id is unique within its board
 * only: every call names the board its card was read on.
 */

const SETTINGS = '/settings?section=hermes';
const POLL_MS = 15_000;
const ICON = 'w-3.5 h-3.5';
/** Hermes takes no card as done without a word of how. */
const BY_HAND = 'Moved to done by hand, from Tars.';
const NO_COLUMNS = boardOf(null).columns;

export default function HermesBoard() {
  const router = useRouter();
  const { agents } = useElectronAgents();
  const [slug, setSlug] = useState('default');
  const [boards, setBoards] = useState<HermesBoardSummary[] | null>(null);
  const [read, setRead] = useState<{ slug: string; board: Board } | null>(null);
  const [failed, setFailed] = useState<{ slug: string; trouble: HermesTrouble; at: number } | null>(null);
  const [host, setHost] = useState('');
  const [now, setNow] = useState(() => new Date());
  const [view, setView] = useState<'board' | 'list'>('board');
  const [kinds, setKinds] = useState<Kind[]>([]);
  const [holders, setHolders] = useState<string[]>([]);
  const [openId, setOpenId] = useState<string | null>(null);
  const [making, setMaking] = useState(false);
  /** A card on its way to another column, shown there until Hermes has answered. */
  const [moving, setMoving] = useState<{ id: string; status: string } | null>(null);
  /** Why a card that was dragged went back. */
  const [refusal, setRefusal] = useState<string | null>(null);
  const reading = useRef(0);

  const load = useCallback(async () => {
    const turn = ++reading.current;
    const hermes = window.electronAPI?.hermes;
    const [list, answer] = await Promise.all([askHermes(() => hermes?.kanbanBoards?.()), askHermes(() => hermes?.kanbanBoard({ board: slug }))]);
    // An older reading that comes late, of another board maybe, does not undo a newer one.
    if (turn !== reading.current) return;
    setNow(new Date());
    if (list.ok) setBoards(list.answer.boards);
    if (answer.ok) setRead({ slug, board: boardOf(answer.answer.board) });
    setFailed(answer.ok ? null : { slug, trouble: answer.trouble, at: Date.now() });
  }, [slug]);

  // While the window is visible: Hermes announces nothing of its boards.
  useEffect(() => {
    const tick = () => { if (document.visibilityState === 'visible') void load(); };
    void load();
    const id = setInterval(tick, POLL_MS);
    document.addEventListener('visibilitychange', tick);
    return () => { clearInterval(id); document.removeEventListener('visibilitychange', tick); };
  }, [load]);
  useEffect(() => {
    void window.electronAPI?.hermes?.getConnection().then(({ baseUrl }) => setHost(hostOf(baseUrl)), () => {});
  }, []);

  const { trouble, at: failedAt } = failed?.slug === slug ? failed : { trouble: null, at: 0 };
  // As last read: what is open over the board stays, with what is typed in it, while Hermes does not answer.
  const last = read?.slug === slug ? read.board : null;
  const board = trouble ? null : last;
  const tasks = useMemo(
    () => (last?.tasks ?? []).map(task => (task.id === moving?.id ? { ...task, status: moving.status } : task)),
    [last, moving],
  );
  const shown = useMemo(() => filterTasks(tasks, { kinds, holders }, agents), [tasks, kinds, holders, agents]);
  const opened = tasks.find(task => task.id === openId);
  const teams = boards ?? (board ? [{ slug, name: slug, total: tasks.length }] : []);
  const name = teams.find(team => team.slug === slug)?.name ?? '';
  const line = ['Hermes', name, trouble ? '' : board ? countLine(shown.length, tasks.length) : 'reading'].filter(Boolean).join(' · ');

  const choose = (next: string) => {
    if (next === slug) return;
    setSlug(next);
    setKinds([]);
    setHolders([]);
    setOpenId(null);
    setRefusal(null);
    setMoving(null);
  };

  const change = async (task: HermesTask, patch: Record<string, unknown>): Promise<HermesTrouble | null> => {
    const reply = await askHermes(() => window.electronAPI?.hermes?.kanbanUpdateTask({ taskId: task.id, patch, board: slug }));
    await load();
    return reply.ok ? null : reply.trouble;
  };
  const move = async (task: HermesTask, status: string) => {
    setMoving({ id: task.id, status });
    const refused = await change(task, status === 'done' ? { status, summary: BY_HAND } : { status });
    setMoving(null);
    return refused;
  };
  const drop = async (task: HermesTask, status: string) => {
    setRefusal(null);
    const refused = await move(task, status);
    if (refused) setRefusal(plainWords(refused.words || troubleTitle(refused)));
  };

  const holderOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const task of tasks) counts.set(holderKey(task, agents), (counts.get(holderKey(task, agents)) ?? 0) + 1);
    return [...counts].map(([value, count]) => ({ value, count, label: holderOf(value, agents)?.name ?? 'unassigned' })).sort((a, b) => a.label.localeCompare(b.label));
  }, [tasks, agents]);

  return (
    <div className="-mx-[26px] -my-[22px] h-[calc(100vh-var(--band,0px))] flex flex-col gap-6 pt-10 pb-8 pl-14 pr-16 max-[1199px]:px-6">
      <header className="shrink-0 flex flex-wrap items-end gap-3">
        <div className="flex-1 min-w-0 flex flex-col gap-1.5">
          <p data-kanban-line className="truncate font-mono text-[12px] leading-[1.45] text-text-muted">{line}</p>
          <h1 className="text-[44px] leading-[1.1] font-semibold tracking-[-0.02em] text-foreground">Kanban</h1>
        </div>
        {trouble?.kind !== 'absent' && (
          <>
            <div role="radiogroup" aria-label="View" className="flex gap-1">
              {([['board', 'Board', Columns3], ['list', 'List', List]] as const).map(([value, label, Icon]) => (
                <button
                  key={value}
                  type="button"
                  role="radio"
                  aria-checked={view === value}
                  aria-label={label}
                  title={label}
                  onClick={() => setView(value)}
                  className={`w-10 h-10 flex items-center justify-center border border-border-accent cursor-pointer transition-colors ${view === value ? 'bg-accent-dim text-accent-ink' : 'text-text-secondary hover:text-foreground hover:bg-secondary'}`}
                >
                  <Icon aria-hidden className="w-4 h-4" />
                </button>
              ))}
            </div>
            <Button variant={trouble ? 'secondary' : 'primary'} disabled={!board} onClick={() => setMaking(true)}><Plus aria-hidden className={ICON} />New task</Button>
          </>
        )}
      </header>

      <div className="flex-1 min-h-0 flex gap-5">
        {teams.length > 0 && trouble?.kind !== 'absent' && (
          <div className="w-[212px] shrink-0 pr-3 border-r border-border flex flex-col gap-0.5 overflow-y-auto">
            <p id="kanban-teams" className="shrink-0 h-7 px-2.5 flex items-end font-mono text-[12px] text-text-muted">Teams</p>
            <div role="listbox" aria-labelledby="kanban-teams" className="flex flex-col gap-0.5">
              {teams.map(team => {
                const on = team.slug === slug;
                return (
                  <button
                    key={team.slug}
                    type="button"
                    role="option"
                    aria-selected={on}
                    onClick={() => choose(team.slug)}
                    className={`h-[52px] px-2.5 flex flex-col justify-center gap-1 text-left cursor-pointer transition-colors focus-visible:-outline-offset-2 ${on ? 'bg-accent-dim text-accent-ink' : 'text-foreground hover:bg-secondary'}`}
                  >
                    <span className="w-full flex items-center gap-2">
                      <span aria-hidden className="w-[18px] h-[18px] shrink-0 flex items-center justify-center border border-border-accent text-[10.5px] font-semibold text-foreground">H</span>
                      <span className={`flex-1 min-w-0 truncate text-[14px] ${on ? 'font-semibold' : ''}`}>{team.name}</span>{' '}
                      {trouble
                        ? <CloudOff aria-hidden className={`${ICON} shrink-0 text-danger`} />
                        : <span className={`shrink-0 font-mono text-[12px] ${on ? '' : 'text-text-muted'}`}>{on && board ? tasks.length : team.total}</span>}
                    </span>{' '}
                    <span className="truncate font-mono text-[11.5px] text-text-muted">{trouble ? 'Hermes · not read' : 'Hermes'}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {trouble ? (
          <Trouble trouble={trouble} where={[host, clockOf(failedAt)].filter(Boolean).join(' · ')} onSettings={() => router.push(SETTINGS)} onRetry={() => void load()} />
        ) : (
          <div className="flex-1 min-w-0 flex flex-col gap-5">
            <div className="shrink-0 flex flex-wrap items-center gap-1.5">
              <FilterMenu label="Assignee" options={holderOptions} chosen={holders} onChange={setHolders} />
              <FilterMenu label="Kind" options={KINDS.map(kind => ({ value: kind, label: kind, count: tasks.filter(task => kindOf(task.status) === kind).length }))} chosen={kinds} onChange={setKinds} />
            </div>
            {refusal && (
              <div role="alert" className="shrink-0 flex items-center gap-2.5 p-3 bg-card text-[13px]">
                <StatusSquare tone="waiting" />
                <span className="shrink-0 text-text-secondary">Not moved. Hermes keeps its status.</span>
                <span className="flex-1 min-w-0 font-mono text-[11.5px] text-text-muted [overflow-wrap:anywhere]">{refusal}</span>
                <button type="button" aria-label="Close" onClick={() => setRefusal(null)} className="shrink-0 text-text-muted hover:text-foreground cursor-pointer"><X aria-hidden className="w-3.5 h-3.5" /></button>
              </div>
            )}
            {!board ? <BoardSkeleton columns={NO_COLUMNS} /> : (
              <div className="relative flex-1 min-h-0 flex flex-col">
                {view === 'list'
                  ? tasks.length > 0 && <TaskList columns={board.columns} tasks={shown} agents={agents} openId={openId} onOpen={setOpenId} />
                  : <BoardColumns columns={board.columns} tasks={shown} agents={agents} now={now} onOpen={setOpenId} onMove={(task, column) => void drop(task, column)} />}
                {tasks.length === 0 && (
                  <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 pointer-events-none">
                    <Inbox aria-hidden className="w-6 h-6 text-text-muted" />
                    <p className="text-[16px] font-semibold text-foreground">{`No tasks on ${name || slug}`}</p>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {last && opened && (
        <TaskPanel
          key={`${slug} ${opened.id}`}
          task={opened}
          board={slug}
          columns={last.columns}
          profiles={last.profiles}
          agents={agents}
          now={now}
          onMove={column => move(opened, column)}
          onGive={assignee => change(opened, { assignee })}
          onChanged={load}
          onClose={() => setOpenId(null)}
        />
      )}
      {making && last && (
        <NewTaskDialog board={slug} boardName={name || slug} profiles={last.profiles} onClose={() => setMaking(false)} onMade={() => { setMaking(false); void load(); }} />
      )}
    </div>
  );
}

/** Why there is no board, and the way out of it (9.36, 9.37, 9.55 and 9.56). */
function Trouble({ trouble, where, onSettings, onRetry }: { trouble: HermesTrouble; where: string; onSettings: () => void; onRetry: () => void }) {
  const retry = (first: boolean) => <Button variant={first ? 'primary' : 'secondary'} onClick={onRetry}><RotateCcw aria-hidden className={ICON} />Retry</Button>;
  const say = (icon: ReactNode, title: string, detail: string, ways: ReactNode) => (
    <div {...(trouble.kind === 'absent' ? { 'data-hermes-absent': true } : { role: 'alert' })} className="flex-1 min-w-0 flex flex-col items-center justify-center gap-4 text-center">
      {icon}
      <h2 className="text-[18px] font-semibold text-foreground">{title}</h2>
      {detail && <p className="max-w-full font-mono text-[12px] text-text-muted [overflow-wrap:anywhere]">{detail}</p>}
      <div className="flex gap-2">{ways}</div>
    </div>
  );
  const off = <CloudOff aria-hidden className="w-7 h-7 text-danger" />;
  const detail = [plainWords(trouble.words), where].filter(Boolean).join(' · ');
  switch (trouble.kind) {
    case 'absent':
      return say(<Unplug aria-hidden className="w-7 h-7 text-text-secondary" />, 'Hermes is not connected', '', <Button variant="primary" onClick={onSettings}><Plug aria-hidden className={ICON} />Connect Hermes</Button>);
    case 'signed-out':
      return say(off, 'Signed out of Hermes', detail, <><Button variant="primary" onClick={onSettings}><LogIn aria-hidden className={ICON} />Sign in to Hermes</Button>{retry(false)}</>);
    case 'silent':
      return say(off, 'Hermes did not answer', detail, retry(true));
    default:
      return say(off, 'Could not read the Hermes board', detail, <>{retry(true)}<Button onClick={onSettings}><Settings aria-hidden className={ICON} />Open Hermes settings</Button></>);
  }
}
