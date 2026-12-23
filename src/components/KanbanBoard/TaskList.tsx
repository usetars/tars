'use client';

import type { AgentStatus } from '@/types/electron';
import { holderOf, kindOf, type HermesTask } from './board-words';
import { ColumnMark, HolderName, Work } from './TaskParts';

const HEAD = 'text-[11.5px] text-text-muted font-mono';

/** The same cards as rows, under the column each is in; a column with none is left out (9.07 of design/b/kanban.pen). */
export function TaskList({ columns, tasks, agents, openId, onOpen }: {
  columns: readonly string[];
  tasks: readonly HermesTask[];
  agents: readonly AgentStatus[];
  /** The one whose panel is open. */
  openId: string | null;
  onOpen: (id: string) => void;
}) {
  return (
    <div className="flex-1 min-h-0 overflow-y-auto">
      <div aria-hidden className={`h-7 pl-[34px] pr-2.5 flex items-center gap-2.5 border-b border-border ${HEAD}`}>
        <span className="w-[72px]">ID</span>
        <span className="w-3.5" />
        <span className="flex-1">Title</span>
        <span className="w-16 text-right">Kind</span>
        <span className="w-[84px] text-right">Run</span>
        <span className="w-[130px] text-right">Assignee</span>
      </div>
      {columns.map(column => {
        const here = tasks.filter(task => task.status === column);
        if (!here.length) return null;
        return (
          <section key={column} aria-label={column}>
            <h2 className="h-8 px-2.5 flex items-center gap-2 bg-card text-[13.5px] font-semibold text-foreground">
              <ColumnMark column={column} />{column}<span className="font-mono text-[12px] font-normal text-text-muted">{here.length}</span>
            </h2>
            {here.map(task => {
              const holder = holderOf(task.assignee, agents);
              return (
                <button
                  key={task.id}
                  type="button"
                  data-task={task.id}
                  onClick={() => onOpen(task.id)}
                  className={`w-full h-10 pl-[34px] pr-2.5 flex items-center gap-2.5 text-left border-b border-border cursor-pointer transition-colors hover:bg-secondary focus-visible:-outline-offset-2 ${openId === task.id ? 'bg-secondary' : ''}`}
                >
                  <span className="w-[72px] shrink-0 truncate font-mono text-[12px] text-text-muted">{task.id}</span>
                  <ColumnMark column={column} />
                  <span className="flex-1 min-w-0 truncate text-[13.5px] text-foreground">{task.title || task.id}</span>
                  <span className="w-16 shrink-0 text-right font-mono text-[11.5px] text-text-secondary">{kindOf(column)}</span>
                  <span className="w-[84px] shrink-0 flex justify-end"><Work task={task} holder={holder} /></span>
                  <span className="w-[130px] shrink-0 flex justify-end"><HolderName holder={holder} /></span>
                </button>
              );
            })}
          </section>
        );
      })}
    </div>
  );
}
