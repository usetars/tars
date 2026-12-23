'use client';

import { useEffect, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ArrowUpToLine, GripVertical, ListOrdered, Pause, Square, X } from 'lucide-react';
import { Button, DialogShell, FloatingPanel, StatusSquare } from '@/components/ui';
import type { AgentStatus } from '@/types/electron';
import { useTaskBanner } from '@/hooks/useTaskBanner';
import { useAgentQueue } from '@/hooks/useAgentQueue';
import type { AgentQueue } from '@/types/electron';
import { cleanLine, clockOf, elapsedSince, sendersOf, toldOf } from '@/lib/task-banner';

interface Waiting { ref: string; from: string; queuedAt: string; firstLine: string }

type Paused = NonNullable<AgentQueue['paused']>;
const afterRestart = (p: Paused) => /^tars restarted/i.test(p.why);
const afterStop = (p: Paused) => /^stopped by/i.test(p.why);

/** What the strip says of a queue kept with nothing in hand: why it is paused (the queue's own words), and when. */
function pausedWords(paused: Paused, n: number): string {
  const why = paused.why.charAt(0).toUpperCase() + paused.why.slice(1);
  if (afterRestart(paused) || afterStop(paused)) return `${why} at ${clockOf(paused.since)}. ${n} waiting, kept and paused.`;
  return `${why} at ${clockOf(paused.since)}. ${n} waiting.`;
}

/**
 * The question before a waiting task goes. Drawn in the body, over a panel in fullscreen as over an agent's window, whose
 * own Escape it keeps from hearing its own.
 */
function Question({ title, subtitle, yes, width, onCancel, onYes, children }: {
  title: string;
  subtitle: string;
  yes: string;
  width: number;
  onCancel: () => void;
  onYes: () => void;
  children?: ReactNode;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      onCancel();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onCancel]);
  return createPortal(
    <div className="relative z-[110] window-no-drag">
      <DialogShell
        width={width}
        onClose={onCancel}
        title={title}
        subtitle={subtitle}
        footerRight={<><Button autoFocus onClick={onCancel}>Cancel</Button><Button variant="danger" onClick={onYes}>{yes}</Button></>}
      >
        {children}
      </DialogShell>
    </div>,
    document.body,
  );
}

/**
 * The task an agent works on, above its terminal, wherever the terminal shows (its Workspace panel, its window): who gave
 * it, since when and for how long, its first line, the tasks waiting behind it, and Stop task, which ends that task only.
 * Frames 4.28 to 4.34 of design/b/shell-home.pen, drawn in an agent's own page, 816 wide. A panel is narrower, so the band
 * gives up words before a button: from 720 px everything is on one line; under it the first line goes below; under 560
 * the waiting tasks' senders and the elapsed time go; under 400, "from" and "since". Those widths are the band's own,
 * padding included: the container carries no padding, its content does (a container query reads the content box).
 *
 * The count opens the agent's queue, over the terminal and never pushing it: pause and resume in its head, move to the
 * head and take back on each item (a question asks once), drag one before another. With no task in hand and a queue kept
 * paused (after a stop, after a restart), a strip takes the band's place. Without the queue's channel, the list has no
 * control. The frames also draw a pencil on each item: nothing can change a waiting task's words yet, so it is not shown.
 */
export default function TaskBanner({ agent }: { agent: AgentStatus }) {
  const banner = useTaskBanner(agent);
  const q = useAgentQueue(agent.id);
  const task = banner?.task ?? null;
  const waiting: Waiting[] = q.queue
    ? q.queue.items.map((i) => ({ ref: i.ref, from: i.from ?? 'someone', queuedAt: i.queuedAt, firstLine: i.title }))
    : banner?.waiting ?? [];
  const paused = q.queue?.paused ?? null;
  const [now, setNow] = useState(() => Date.now());
  const [open, setOpen] = useState(false);
  // Where the list hangs from: 12px in from the banner's right edge, at its foot. The list floats over the chat from
  // there (FloatingPanel) and never makes the pane taller.
  const listAnchor = useRef<HTMLSpanElement>(null);
  const countButton = useRef<HTMLButtonElement>(null);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The item whose question is open, or 'all' for Drop them. */
  const [asking, setAsking] = useState<string | null>(null);
  const [dragged, setDragged] = useState<string | null>(null);

  useEffect(() => {
    if (!task) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [task]);
  useEffect(() => { setError(null); }, [task?.ref]);
  useEffect(() => { if (waiting.length === 0) { setOpen(false); setAsking(null); } }, [waiting.length]);

  if (!task && !(paused && waiting.length > 0)) return null;

  const stop = async () => {
    if (!task) return;
    setStopping(true);
    setError(null);
    try {
      const result = await window.electronAPI?.agent?.stopTask?.(agent.id, task.ref);
      if (result && !result.success) setError(result.error ? `This task could not be stopped: ${result.error}` : 'This task could not be stopped.');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setStopping(false);
    }
  };

  const drop = (before: string) => (e: DragEvent) => {
    e.preventDefault();
    if (dragged && dragged !== before) void q.move(dragged, before);
    setDragged(null);
  };

  const count = waiting.length > 0 && (
    <button
      ref={countButton}
      type="button"
      aria-expanded={open}
      onClick={() => setOpen((v) => !v)}
      className={`h-8 shrink-0 flex items-center gap-1.5 px-2.5 text-[13px] font-medium text-foreground transition-colors ${open ? 'bg-secondary' : 'hover:bg-secondary'}`}
    >
      <ListOrdered aria-hidden className="hidden @min-[400px]:block w-3.5 h-3.5 shrink-0 text-text-secondary" />
      <span>{waiting.length} waiting</span>
      {task && <span className="hidden @min-[560px]:inline font-normal text-text-secondary">· {sendersOf(waiting)}</span>}
      {paused && task && <span className="font-mono text-[11.5px] font-normal text-warning">paused</span>}
    </button>
  );

  const asked = waiting.find((w) => w.ref === asking);
  const question = asked ? (
    <Question
      width={600}
      title="Take back this task?"
      subtitle={asked.from === 'you' ? 'It never started.' : `${toldOf([asked])}: it never started, it was taken back by you.`}
      yes="Take it back"
      onCancel={() => setAsking(null)}
      onYes={() => { setAsking(null); void q.cancel(asked.ref); }}
    >
      <div className="px-4 py-3.5 bg-secondary flex flex-col gap-1.5">
        <p className="truncate font-mono text-[11.5px] text-text-secondary">from {cleanLine(asked.from, 40)} · queued {clockOf(asked.queuedAt)}</p>
        <p className="text-[14.5px] text-foreground [overflow-wrap:anywhere]">{cleanLine(asked.firstLine, 300)}</p>
      </div>
    </Question>
  ) : asking === 'all' && waiting.length > 0 ? (
    <Question
      width={560}
      title={`Drop ${waiting.length} waiting ${waiting.length === 1 ? 'task' : 'tasks'}?`}
      subtitle={`${toldOf(waiting)} ${waiting.length === 1 ? 'it was' : 'they were'} dropped.`}
      yes={`Drop ${waiting.length}`}
      onCancel={() => setAsking(null)}
      onYes={() => { setAsking(null); void q.drop(); }}
    />
  ) : null;

  // Put away while a question is up: the list is drawn over the page's dialogs.
  const list = open && !question && waiting.length > 0 && (
    <>
    <span ref={listAnchor} aria-hidden className="absolute right-3 bottom-0 w-0 h-0" />
    <FloatingPanel anchor={listAnchor} align="right" gap={4} fitAnchor={false} takeFocus opener={countButton} onLeave={() => setOpen(false)} className="@container w-[440px] max-w-[calc(100vw-16px)] overflow-y-auto bg-card border border-border-accent">
    <div data-queue-list className="px-[18px] py-3">
      <div className="flex items-center gap-2.5 pb-2">
        <span className="shrink-0 text-[15px] font-semibold text-foreground">Waiting · {waiting.length}</span>
        <span className="min-w-0 truncate font-mono text-[11.5px] text-text-muted">{paused ? `paused at ${clockOf(paused.since)}` : 'in the order they run'}</span>
        <span className="flex-1" />
        {q.has && (paused
          ? <Button size="sm" onClick={() => void q.resume()}>Resume</Button>
          : <Button size="sm" variant="ghost" onClick={() => void q.pause()}><Pause className="w-[15px] h-[15px]" />Pause</Button>)}
      </div>
      {q.error && <p role="alert" className="pb-2 text-[14px] text-danger [overflow-wrap:anywhere]">{q.error}</p>}
      <ul aria-label="Tasks waiting">
        {waiting.map((w, i) => (
          <li
            key={w.ref}
            draggable={q.has}
            onDragStart={() => setDragged(w.ref)}
            onDragEnd={() => setDragged(null)}
            onDragOver={(e) => { if (dragged) e.preventDefault(); }}
            onDrop={drop(w.ref)}
            className={`min-h-[60px] px-2 flex items-center gap-2.5 border-t ${dragged && dragged !== w.ref ? 'border-border-accent' : 'border-border'} ${dragged === w.ref ? 'bg-secondary' : ''}`}
          >
            {q.has && <GripVertical className="w-3.5 h-3.5 shrink-0 text-text-muted cursor-grab" aria-hidden />}
            <span className="shrink-0 font-mono text-[11.5px] text-text-muted">{i + 1}</span>
            <div className="flex-1 min-w-0 flex flex-col gap-0.5">
              <p className="flex items-baseline gap-2.5 min-w-0">
                <span className="min-w-0 truncate text-[13.5px] font-medium text-foreground">from {cleanLine(w.from, 40)}</span>
                <span className="shrink-0 font-mono text-[11.5px] text-text-muted">queued {clockOf(w.queuedAt)}</span>
              </p>
              <p data-first-line title={w.firstLine} className="truncate text-[14px] text-text-secondary">{cleanLine(w.firstLine, 100)}</p>
            </div>
            {q.has && (
              <span className="shrink-0 flex items-center gap-1">
                {i > 0 && <Button size="icon" variant="ghost" aria-label="Move to the head" title="Move to the head" onClick={() => void q.move(w.ref, null)}><ArrowUpToLine className="w-[15px] h-[15px]" /></Button>}
                <Button size="icon" variant="ghost" aria-label="Take back" title="Take back" onClick={() => setAsking(w.ref)}><X className="w-[15px] h-[15px]" /></Button>
              </span>
            )}
          </li>
        ))}
      </ul>
    </div>
    </FloatingPanel>
    </>
  );

  // Nothing in hand, the queue kept paused: the strip, in the banner's place.
  if (!task && paused) {
    return (
      <div data-queue-strip role="status" className="@container relative shrink-0 bg-card border-b border-border select-none">
        <div className="min-h-12 flex items-center gap-2.5 px-3.5 min-w-0">
          <StatusSquare tone="waiting" />
          <p title={pausedWords(paused, waiting.length)} className="flex-1 min-w-0 truncate text-[14px] text-warning">{pausedWords(paused, waiting.length)}</p>
          {count}
          <Button size="sm" variant={afterStop(paused) ? 'secondary' : 'primary'} className="shrink-0" onClick={() => void q.resume()}>Resume</Button>
          {afterStop(paused) && <Button size="sm" variant="danger" className="shrink-0" onClick={() => setAsking('all')}>Drop them</Button>}
        </div>
        {question}
        {list}
      </div>
    );
  }
  if (!task) return null;

  const from = cleanLine(task.from, 40);
  const firstLine = cleanLine(task.firstLine, 100);
  return (
    <div
      data-task-banner
      role="status"
      aria-label={`Task from ${from}`}
      className="@container relative shrink-0 bg-card border-b border-border select-none"
    >
      <div className="py-2 pl-4 pr-3">
        <div className="flex items-center gap-3 min-w-0">
          <StatusSquare tone="running" />
          <div className="flex-1 min-w-0 flex flex-col gap-0.5 @min-[720px]:flex-row @min-[720px]:items-baseline @min-[720px]:gap-3">
            <p className="min-w-0 truncate text-[14px] leading-tight font-medium text-foreground @min-[720px]:shrink-0 @min-[720px]:max-w-[60%]">
              <span className="hidden @min-[560px]:inline">Task </span>
              <span className="hidden @min-[400px]:inline">from </span>
              {from}{' '}
              <span className="hidden @min-[400px]:inline">since </span>
              {clockOf(task.startedAt)}
              <span className="hidden @min-[560px]:inline"> · {elapsedSince(task.startedAt, now)}</span>
            </p>
            <p className="min-w-0 truncate text-[14px] leading-tight text-text-secondary" title={firstLine}>{firstLine}</p>
          </div>
          {count}
          <Button size="sm" className="shrink-0" onClick={stop} disabled={stopping}><Square className="hidden @min-[400px]:block w-[15px] h-[15px]" />Stop task</Button>
        </div>
        {error && <p role="alert" className="mt-1.5 text-[14px] text-danger [overflow-wrap:anywhere]">{error}</p>}
      </div>
      {question}
      {list}
    </div>
  );
}
