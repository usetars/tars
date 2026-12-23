'use client';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { CirclePause, RotateCcw, Trash2 } from 'lucide-react';
import { BrandSpinner, Button, DialogShell, Input, StatusSquare } from '@/components/ui';
import { CloseButton, SidePanel } from '@/components/SidePanel';
import { agentHref } from '@/lib/open-agent';
import type { AgentStatus } from '@/types/electron';
import { tookWords } from '@/app/crons/job-words';
import { activityOf, creatorOf, dayTime, holderOf, kindOf, plainWords, projectOf, workOf, type HermesTask, type HermesTaskDetail } from './board-words';
import { askHermes, troubleTitle, type HermesTrouble } from './hermes-error';
import { ColumnMark, HolderName, Work } from './TaskParts';
import { ColumnPicker, HolderPicker } from './TaskPickers';

const VALUE = 'min-w-0 h-8 flex items-center gap-1.5 text-[13.5px] text-foreground';
const PICK = `${VALUE} px-1.5 -mx-1.5 cursor-pointer transition-colors hover:bg-secondary disabled:cursor-default`;

function Prop({ name, note, children }: { name: string; note?: ReactNode; children: ReactNode }) {
  return (
    <div className="h-8 flex items-center gap-2">
      <span className="w-[92px] shrink-0 font-mono text-[12px] text-text-muted">{name}</span>
      {children}
      {note && <span className="ml-auto shrink-0 font-mono text-[11.5px] text-text-muted">{note}</span>}
    </div>
  );
}

/** `again`: Retry sends the comment, as it is typed then. */
interface Refusal { title: string; words: string; again?: boolean }

/**
 * One card, at the right and over the board (9.05 and 9.47 to 9.51 of design/b/kanban.pen): what it is, who has it, what
 * happened to it, and what can be done. What Hermes refuses is said here, in its words, and nothing typed is lost.
 */
export function TaskPanel({ task, board, columns, profiles, agents, now, onMove, onGive, onChanged, onClose }: {
  task: HermesTask;
  board: string;
  columns: readonly string[];
  profiles: readonly string[];
  agents: readonly AgentStatus[];
  now: Date;
  /** Both answer why Hermes refused, or null. */
  onMove: (column: string) => Promise<HermesTrouble | null>;
  onGive: (assignee: string) => Promise<HermesTrouble | null>;
  /** A comment was added, or the card removed: the board is read again. */
  onChanged: () => Promise<void>;
  onClose: () => void;
}) {
  const [detail, setDetail] = useState<HermesTaskDetail | null>(null);
  const [unread, setUnread] = useState<string | null>(null);
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState<'comment' | 'change' | null>(null);
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const [asking, setAsking] = useState(false);
  const reading = useRef(0);
  const { id } = task;

  const read = useCallback(async () => {
    const turn = ++reading.current;
    const reply = await askHermes(() => window.electronAPI?.hermes?.kanbanGetTask({ taskId: id, board }));
    if (turn !== reading.current) return;
    if (reply.ok) setDetail(reply.answer.detail as HermesTaskDetail);
    setUnread(reply.ok ? null : plainWords(reply.trouble.words || troubleTitle(reply.trouble)));
  }, [id, board]);
  // Again when the board shows that something happened to it.
  useEffect(() => { void read(); }, [read, task.status, task.assignee, task.comment_count]);

  const refused = (title: string, trouble: HermesTrouble, again = false) => setRefusal({ title, words: plainWords(trouble.words), again });
  const change = async (title: string, ask: () => Promise<HermesTrouble | null>) => {
    setBusy('change');
    setRefusal(null);
    const trouble = await ask();
    setBusy(null);
    if (trouble) refused(title, trouble);
  };
  const send = async () => {
    if (!comment.trim() || busy) return;
    setBusy('comment');
    setRefusal(null);
    const reply = await askHermes(() => window.electronAPI?.hermes?.kanbanAddComment({ taskId: id, body: comment.trim(), board }));
    if (reply.ok) {
      setComment('');
      await Promise.all([read(), onChanged()]);
    } else refused('Could not post the comment.', reply.trouble, true);
    setBusy(null);
  };
  const remove = async () => {
    setAsking(false);
    setBusy('change');
    setRefusal(null);
    const reply = await askHermes(() => window.electronAPI?.hermes?.kanbanDeleteTask({ taskId: id, board }));
    setBusy(null);
    if (!reply.ok) { refused('Not removed.', reply.trouble); return; }
    onClose();
    await onChanged();
  };

  const holder = holderOf(task.assignee, agents);
  const project = projectOf(task);
  const waits = task.status === 'blocked' ? (detail?.link_tasks ?? []).filter(one => detail?.links?.parents?.includes(one.id) && one.status !== 'done') : [];
  const told = detail ? activityOf({ ...detail, task }, holder, now) : [];
  const since = task.status === 'running' ? task.current_run_started_at : null;

  return (
    <SidePanel label={task.title || id} onClose={onClose} className="w-[460px] gap-2 px-6">
      <div className="shrink-0 flex items-center gap-2">
        <span className="h-[22px] px-[7px] flex items-center bg-bg-tertiary font-mono text-[11.5px] text-foreground">Hermes</span>
        <span className="flex-1 min-w-0 truncate font-mono text-[12px] text-text-muted">{[project, id].filter(Boolean).join(' · ')}</span>
        <CloseButton onClick={onClose} />
      </div>
      <h2 className="shrink-0 text-[22px] leading-[1.25] font-semibold text-foreground [overflow-wrap:anywhere]">{task.title || id}</h2>
      {task.body && <p className="shrink-0 text-[14px] leading-[1.5] text-foreground whitespace-pre-line [overflow-wrap:anywhere]">{task.body}</p>}
      {waits.length > 0 && (
        <p className="shrink-0 flex items-center gap-1.5 font-mono text-[11px] text-status-waiting">
          <CirclePause aria-hidden className="w-3 h-3 shrink-0" />{`waits on ${waits.map(one => one.id).join(', ')}`}
        </p>
      )}
      <div className="shrink-0 border-y border-border py-2 flex flex-col gap-2">
        <Prop name="Column" note={`kind: ${kindOf(task.status)}`}>
          <ColumnPicker columns={columns} value={task.status} disabled={!!busy} onChoose={column => void change('Not moved. Hermes keeps its status.', () => onMove(column))} className={PICK}>
            <ColumnMark column={task.status} />{task.status}
          </ColumnPicker>
        </Prop>
        <Prop name="Assignee" note={holder?.profile && 'Hermes profile'}>
          <HolderPicker profiles={profiles} value={holder ? task.assignee ?? '' : ''} name={holder?.name ?? 'unassigned'} disabled={!!busy} onChoose={next => void change('Not given. Hermes keeps its assignee.', () => onGive(next))} className={PICK}>
            <HolderName holder={holder} />
          </HolderPicker>
          <Work task={task} holder={holder} />
          {holder?.agent && <Link href={agentHref(holder.agent.id)} aria-label={`Open ${holder.name}`} className="ml-auto shrink-0 text-[12px] text-text-secondary hover:text-foreground underline underline-offset-2">Open</Link>}
        </Prop>
        {project && <Prop name="Project"><span className={`${VALUE} truncate`}>{project}</span></Prop>}
        <Prop name="Created" note={`by ${creatorOf(task)}`}><span className={VALUE}>{dayTime(task.created_at, now)}</span></Prop>
      </div>

      <h3 className="shrink-0 h-7 flex items-center text-[14px] font-semibold text-foreground">Activity</h3>
      {!detail && !unread && <div className="flex justify-center py-4"><BrandSpinner label="Activity" /></div>}
      {unread && <p role="alert" className="text-[13.5px] text-text-secondary [overflow-wrap:anywhere]">{unread}</p>}
      <ul className="shrink-0 flex flex-col">
        {told.map(({ key, who, what, when, comment: said }) => (
          <li key={key} data-told className="min-h-8 py-1.5 flex items-baseline gap-1.5 border-b border-border text-[13.5px] leading-[1.45]">
            <span className="shrink-0 max-w-[40%] truncate text-foreground">{who}</span>{' '}
            <span className={`flex-1 min-w-0 [overflow-wrap:anywhere] ${said ? 'text-foreground whitespace-pre-line' : 'text-text-secondary'}`}>{what}</span>{' '}
            <span className="shrink-0 font-mono text-[11.5px] text-text-muted">{when}</span>
          </li>
        ))}
      </ul>
      <form className="shrink-0 relative" onSubmit={event => { event.preventDefault(); void send(); }}>
        <Input aria-label="Leave a comment" placeholder="Leave a comment" className="!px-0 !text-[13.5px]" value={comment} readOnly={busy === 'comment'} onChange={e => setComment(e.target.value)} />
        {busy === 'comment' && <span role="status" className="absolute right-0 top-1/2 -translate-y-1/2 font-mono text-[11.5px] text-text-muted">sending</span>}
      </form>
      {refusal && (
        <div role="alert" className="shrink-0 flex flex-wrap items-center gap-2 text-[13px]">
          <StatusSquare tone="error" />
          <span className="text-danger">{refusal.title}</span>
          <span className="flex-1 min-w-0 font-mono text-[11.5px] text-text-muted [overflow-wrap:anywhere]">{refusal.words}</span>
          {refusal.again && <Button size="sm" onClick={() => void send()}><RotateCcw aria-hidden className="w-3.5 h-3.5" />Retry</Button>}
        </div>
      )}

      <div className="flex-1" />
      {holder && workOf(task, holder) === 'working' && (
        <p className="shrink-0 h-10 flex items-center gap-2 font-mono text-[12px] text-status-running">
          <StatusSquare tone="running" />{`${holder.name} is running it${since ? ` · ${tookWords(Math.max(0, Math.floor((now.getTime() / 1000 - since) / 60)) * 60_000)}` : ''}`}
        </p>
      )}
      <div className="shrink-0">
        <Button size="sm" variant="danger" disabled={!!busy} onClick={() => setAsking(true)}><Trash2 aria-hidden className="w-3.5 h-3.5" />Remove</Button>
      </div>

      {asking && (
        <DialogShell
          onClose={() => setAsking(false)}
          title={`Remove ${id}?`}
          subtitle={task.title}
          footerRight={
            <>
              <Button onClick={() => setAsking(false)}>Cancel</Button>
              <Button variant="danger" onClick={() => void remove()}><Trash2 aria-hidden className="w-3.5 h-3.5" />Remove</Button>
            </>
          }
        />
      )}
    </SidePanel>
  );
}
