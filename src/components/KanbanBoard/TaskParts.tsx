'use client';

import { Circle, CircleCheck, CircleDashed, CircleDot, CirclePause, CircleUser, type LucideIcon } from 'lucide-react';
import { AgentMark } from '@/components/ui';
import { StateMark } from '@/components/NewShell/SidebarRow';
import { doneWords, workOf, type HermesTask, type Holder } from './board-words';

/** The small parts a card, a row of the list and the panel share (9.03, 9.05 and 9.07 of design/b/kanban.pen). */

const MARKS: Record<string, { icon: LucideIcon; ink: string }> = {
  scheduled: { icon: CircleDashed, ink: 'text-text-secondary' },
  running: { icon: CircleDot, ink: 'text-primary' },
  review: { icon: CircleDot, ink: 'text-primary' },
  blocked: { icon: CirclePause, ink: 'text-status-waiting' },
  done: { icon: CircleCheck, ink: 'text-status-running' },
};

export function ColumnMark({ column }: { column: string }) {
  const { icon: Icon, ink } = MARKS[column] ?? { icon: Circle, ink: 'text-text-secondary' };
  return <Icon aria-hidden className={`w-3.5 h-3.5 shrink-0 ${ink}`} />;
}

export function HolderName({ holder }: { holder: Holder | null }) {
  if (!holder) return <span className="font-mono text-[11.5px] text-text-muted">unassigned</span>;
  return (
    <span className="min-w-0 flex items-center gap-1.5 font-mono text-[12px] text-text-secondary">
      {holder.agent
        ? <AgentMark name={holder.name} orchestrator={holder.agent.role === 'orchestrator'} />
        : <CircleUser aria-hidden className="w-[13px] h-[13px] shrink-0 text-text-muted" />}
      <span className="truncate">{holder.name}</span>
    </span>
  );
}

/** What its holder does on it now, in Tars's words for an agent's state. Nothing for one at rest. */
export function Work({ task, holder }: { task: HermesTask; holder: Holder | null }) {
  const state = workOf(task, holder);
  return state && <StateMark state={state} />;
}

export function DoneBy({ task, holder, now }: { task: HermesTask; holder: Holder | null; now: Date }) {
  const words = doneWords(task, holder, now);
  return words ? <span className="font-mono text-[11px] text-text-muted">{words}</span> : null;
}
