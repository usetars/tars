'use client';

import { Folder } from 'lucide-react';
import { AgentMark } from '@/components/ui';
import { StateMark } from '@/components/NewShell/SidebarRow';
import { projectNameOf } from '@/hooks/useChats';
import { agentCount, teamByState } from '@/lib/agents-page';
import { tildePath } from '@/lib/display-path';
import { agentSays } from '@/lib/home';
import { pathOf, stateOf } from '@/lib/project-counts';
import type { AgentStatus } from '@/types/electron';

const HEAD = 'pt-3 pb-1 font-mono text-[12px] text-text-muted';

/** Team in an orchestrator's detail: its project's other agents, by what they do, and every project with its agents. */
export function DetailTeam({ lead, agents, projects, now, onOpen }: {
  lead: AgentStatus;
  agents: readonly AgentStatus[];
  projects: readonly string[];
  now: Date;
  onOpen: (id: string) => void;
}) {
  return (
    <div className="-mt-3 flex flex-col">
      {teamByState(agents, lead).map(group => (
        <section key={group.word} aria-label={group.word}>
          <h3 className={HEAD}>{`${group.word} · ${group.agents.length}`}</h3>
          <ul>
            {group.agents.map(agent => (
              <li key={agent.id} className="border-b border-border">
                <button type="button" onClick={() => onOpen(agent.id)} className="w-full py-2 flex items-center gap-3 text-left hover:bg-secondary transition-colors focus-visible:-outline-offset-2">
                  <AgentMark name={agent.name || agent.id} />
                  <span className="flex-1 min-w-0 flex flex-col">
                    <span className="truncate text-[14.5px] leading-[1.45] font-medium text-foreground">{agent.name || agent.id}</span>{' '}
                    <span data-volatile className="truncate text-[13px] leading-[1.45] text-text-secondary" title={agentSays(agent, now)}>{agentSays(agent, now)}</span>
                  </span>{' '}
                  <StateMark state={stateOf(agent)} />
                </button>
              </li>
            ))}
          </ul>
        </section>
      ))}
      <section aria-label="Projects">
        <h3 className={HEAD}>{`Projects · ${projects.length}`}</h3>
        <ul>
          {projects.map(path => (
            <li key={path} title={path} className="h-10 flex items-center gap-2.5">
              <Folder aria-hidden className="w-3.5 h-3.5 shrink-0 text-text-muted" />
              <span className="shrink-0 max-w-[45%] truncate text-[14.5px] text-foreground">{projectNameOf(path)}</span>{' '}
              <span className="flex-1 min-w-0 truncate font-mono text-[11.5px] text-text-muted">{tildePath(path)}</span>{' '}
              <span className="shrink-0 font-mono text-[11.5px] text-text-muted">{agentCount(agents.filter(agent => pathOf(agent.projectPath) === pathOf(path)).length)}</span>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
