'use client';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import type { AgentStatus } from '@/types/electron';
import { holderOf, kindOf, projectOf, type HermesTask } from './board-words';
import { ColumnMark, DoneBy, HolderName, Work } from './TaskParts';

/** What a scroller hides at its left and at its right, in whole pixels. */
function useHidden() {
  const box = useRef<HTMLDivElement>(null);
  const [hidden, setHidden] = useState({ left: false, right: false });
  const measure = useCallback(() => {
    const at = box.current;
    if (!at) return;
    const next = { left: at.scrollLeft > 1, right: at.scrollLeft + at.clientWidth < at.scrollWidth - 1 };
    setHidden(was => (was.left === next.left && was.right === next.right ? was : next));
  }, []);
  useEffect(() => {
    const observer = new ResizeObserver(measure);
    if (box.current) observer.observe(box.current);
    return () => observer.disconnect();
  }, [measure]);
  return { box, hidden, measure };
}

/** The strip at an edge of the columns, which brings the ones past it (9.03, 9.31). */
function Edge({ side, onClick }: { side: 'left' | 'right'; onClick: () => void }) {
  const Icon = side === 'left' ? ChevronLeft : ChevronRight;
  return (
    <button type="button" aria-label={side === 'left' ? 'Columns before' : 'More columns'} onClick={onClick} className="w-10 shrink-0 flex items-center justify-center bg-bg-tertiary text-text-secondary hover:text-foreground transition-colors cursor-pointer">
      <Icon aria-hidden className="w-[18px] h-[18px]" />
    </button>
  );
}

function TaskCard({ task, agents, now, dragged, onOpen, onDrag }: {
  task: HermesTask;
  agents: readonly AgentStatus[];
  now: Date;
  dragged: boolean;
  onOpen: () => void;
  onDrag: (dragging: boolean) => void;
}) {
  const holder = holderOf(task.assignee, agents);
  const fading = useRef<ReturnType<typeof setTimeout>>(undefined);
  return (
    <div
      data-task={task.id}
      role="button"
      tabIndex={0}
      draggable
      onClick={onOpen}
      onKeyDown={event => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        onOpen();
      }}
      onDragStart={event => {
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', task.id);
        // The picture that follows the mouse is taken as this returns: outlined first, faded in its column after (9.60).
        event.currentTarget.classList.replace('border-border', 'border-primary');
        fading.current = setTimeout(() => onDrag(true));
      }}
      onDragEnd={event => {
        clearTimeout(fading.current);
        event.currentTarget.classList.replace('border-primary', 'border-border');
        onDrag(false);
      }}
      className={`flex flex-col gap-2 px-3 py-[11px] bg-card border border-border cursor-pointer transition-colors hover:bg-secondary focus-visible:-outline-offset-2 ${dragged ? 'opacity-35' : ''}`}
    >
      <span className="truncate font-mono text-[11px] leading-[1.4] text-text-muted">{[projectOf(task), task.id].filter(Boolean).join(' ')}</span>
      <span className="text-[13.5px] leading-[1.4] text-foreground [overflow-wrap:anywhere]">{task.title || task.id}</span>
      <HolderName holder={holder} />
      <Work task={task} holder={holder} />
      <DoneBy task={task} holder={holder} now={now} />
    </div>
  );
}

const FACE = 'flex-1 min-w-[196px] min-h-0 flex flex-col gap-2';

function ColumnHead({ column, count }: { column: string; count: ReactNode }) {
  return (
    <>
      <h2 className="shrink-0 h-8 flex items-center gap-2 text-[13.5px] font-semibold text-foreground">
        <ColumnMark column={column} />{column}<span className="font-mono text-[12px] font-normal text-text-muted">{count}</span>
      </h2>
      <p className="shrink-0 h-5 flex items-center font-mono text-[11.5px] text-text-muted">{`kind: ${kindOf(column)}`}</p>
    </>
  );
}

/** The board while it is read: its columns, and the place of two cards in each (9.35). */
export function BoardSkeleton({ columns }: { columns: readonly string[] }) {
  return (
    <div role="status" aria-label="Reading the Hermes board" className="flex-1 min-h-0 flex gap-2.5 overflow-hidden">
      {columns.map(column => (
        <div key={column} className={FACE}>
          <ColumnHead column={column} count="" />
          {[1, 2].map(card => (
            <div key={card} aria-hidden className="flex flex-col gap-2 px-3 py-[11px] bg-card border border-border">
              <span className="w-[90px] h-2.5 bg-bg-tertiary" />
              <span className="w-full h-3 bg-bg-tertiary" />
              <span className="w-20 h-2.5 bg-bg-tertiary" />
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

/** The board: a column for each of Hermes's, a card dragged from one to another (9.03, 9.31, 9.60 and 9.62). */
export function BoardColumns({ columns, tasks, agents, now, onOpen, onMove }: {
  columns: readonly string[];
  tasks: readonly HermesTask[];
  agents: readonly AgentStatus[];
  now: Date;
  onOpen: (id: string) => void;
  onMove: (task: HermesTask, column: string) => void;
}) {
  const { box, hidden, measure } = useHidden();
  const [dragged, setDragged] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const scroll = (way: 1 | -1) => box.current?.scrollBy({ left: way * box.current.clientWidth, behavior: 'smooth' });
  const task = tasks.find(one => one.id === dragged);
  return (
    <div className="flex-1 min-h-0 flex gap-2.5">
      {hidden.left && <Edge side="left" onClick={() => scroll(-1)} />}
      <div ref={box} onScroll={measure} className="flex-1 min-w-0 flex gap-2.5 overflow-x-auto [scrollbar-width:none]">
        {columns.map(column => {
          const here = tasks.filter(one => one.status === column);
          return (
            <section
              key={column}
              data-column={column}
              aria-label={column}
              onDragOver={event => {
                if (!task) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = 'move';
                setOver(column);
              }}
              onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(was => (was === column ? null : was)); }}
              onDrop={event => {
                event.preventDefault();
                setOver(null);
                if (task && task.status !== column) onMove(task, column);
              }}
              className={`${FACE} ${task && over === column && task.status !== column ? 'bg-accent-dim' : ''}`}
            >
              <ColumnHead column={column} count={here.length} />
              <div className="flex-1 min-h-0 flex flex-col gap-2 overflow-y-auto">
                {here.map(one => (
                  <TaskCard
                    key={one.id}
                    task={one}
                    agents={agents}
                    now={now}
                    dragged={dragged === one.id}
                    onOpen={() => onOpen(one.id)}
                    onDrag={on => { setDragged(on ? one.id : null); if (!on) setOver(null); }}
                  />
                ))}
              </div>
            </section>
          );
        })}
      </div>
      {hidden.right && <Edge side="right" onClick={() => scroll(1)} />}
    </div>
  );
}
