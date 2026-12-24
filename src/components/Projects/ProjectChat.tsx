import Link from 'next/link';
import { RunButton, type AgentActions } from '@/components/AgentsPage/AgentRow';
import { StateMark } from '@/components/NewShell/SidebarRow';
import { AgentMark } from '@/components/ui';
import { agentHref } from '@/lib/open-agent';
import { stateOf } from '@/lib/project-counts';
import { chatHoldsBack, fieldSays, foundWhen } from '@/lib/projects-page';
import type { SidebarRow } from '@/lib/sidebar-rows';
import { flat } from '@/lib/stop-line';
import type { AgentStatus } from '@/types/electron';

/**
 * A chat on its project's page (8.07 of design/b/projects.pen): its title, what is said of it, and when. While the
 * project's folder is missing and its agent has a terminal open, its state and Stop take the place of the date (8.48).
 */
export function ProjectChat({ row, agent, actions, now }: { row: SidebarRow; agent: AgentStatus | undefined; actions: Pick<AgentActions, 'run' | 'running'>; now: Date }) {
  const left = agent ? fieldSays(agent) : null;
  const said = left ?? (flat(agent?.checkpoint?.line) || flat(agent?.currentTask));
  const at = row.kind === 'chat' ? row.chat.lastActivityAt : agent?.restSince ?? agent?.statusSince;
  // Named by its chat: what this page calls it, in what Stop asks too.
  const holds = agent && chatHoldsBack(agent) ? { ...agent, name: row.title } : null;
  return (
    <li className="h-12 flex items-center gap-3 border-b border-border">
      <Link data-project-chat href={row.kind === 'chat' ? `/chats?chat=${encodeURIComponent(row.chat.id)}` : agentHref(row.agentId)} className="group flex-1 min-w-0 h-full flex items-center gap-3 focus-visible:-outline-offset-2">
        <AgentMark name={row.title} orchestrator={agent?.role === 'orchestrator'} />
        <span title={row.title} className="max-w-[60%] shrink-0 truncate text-[14.5px] font-semibold text-foreground group-hover:underline">{row.title}</span>{' '}
        <span data-volatile title={said} className={`flex-1 min-w-0 truncate text-[13.5px] ${left ? 'text-status-waiting' : 'text-text-secondary'}`}>{said}</span>{' '}
        {holds
          ? <StateMark state={stateOf(holds)} />
          : <span data-volatile className="shrink-0 font-mono text-[11.5px] text-text-muted">{foundWhen(Date.parse(at ?? ''), now)}</span>}
      </Link>
      {holds && <RunButton agent={holds} actions={actions} size="sm" className="w-[108px] shrink-0" />}
    </li>
  );
}
