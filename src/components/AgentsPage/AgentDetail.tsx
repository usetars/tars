'use client';

import { useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { GitCompare, MessageSquare, Pencil, X } from 'lucide-react';
import { AgentMark, Button } from '@/components/ui';
import { StateMark } from '@/components/NewShell/SidebarRow';
import { AgentPermissionDecisions } from '@/components/PermissionDecisionsList';
import { DETAIL_TABS, detailTabs, type DetailTab } from '@/lib/agents-page';
import { agentSays } from '@/lib/home';
import { stateOf } from '@/lib/project-counts';
import { agentLine } from '@/lib/sidebar-rows';
import type { AgentStatus } from '@/types/electron';
import { RunButton, type AgentActions } from './AgentRow';
import { DetailFiles } from './DetailFiles';
import { DetailGit } from './DetailGit';
import { DetailSkills } from './DetailSkills';
import { DetailTeam } from './DetailTeam';

const ICON = 'w-[15px] h-[15px] shrink-0';

/** What is over the page and takes Escape for itself. */
const OVER = '[role="dialog"], [role="menu"], [role="listbox"]';

/**
 * An agent's detail, at the right of the Agents page and over its end (7.35 of design/b/agents.pen, the owner's choice
 * of 22/12): what it is and does, what can be done, and its tabs. It takes 620, 520 on a small window, and the whole
 * width under 900. Escape closes it, unless something is open over it.
 */
export function AgentDetail({ agent, agents, projects, now, actions, problem, onOpen, onClose, onBrowse, onChanged }: {
  agent: AgentStatus;
  agents: readonly AgentStatus[];
  projects: readonly string[];
  now: Date;
  actions: AgentActions;
  /** Why what was asked of it was refused. */
  problem: string | null;
  onOpen: (id: string) => void;
  onClose: () => void;
  onBrowse?: () => Promise<string | null>;
  onChanged: () => void;
}) {
  const tabs = detailTabs(agent);
  const [chosen, setChosen] = useState<DetailTab>(tabs[0]);
  // Its role can change while it is open, and its tabs with it.
  const tab = tabs.includes(chosen) ? chosen : tabs[0];
  const id = useId();
  const strip = useRef<HTMLDivElement>(null);
  const folder = agent.worktreePath || agent.projectPath;
  const name = agent.name || 'Unnamed agent';
  const says = agentSays(agent, now);
  const line = [agent.role === 'orchestrator' && 'orchestrator', agentLine(agent), agent.effort].filter(Boolean).join(' · ');

  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector(OVER)) return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const onTabKey = (event: KeyboardEvent) => {
    const from = tabs.indexOf(tab);
    const to = { ArrowRight: (from + 1) % tabs.length, ArrowLeft: (from + tabs.length - 1) % tabs.length, Home: 0, End: tabs.length - 1 }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    setChosen(tabs[to]);
    strip.current?.querySelectorAll<HTMLElement>('[role="tab"]')[to]?.focus();
  };

  return (
    <aside
      data-agent-detail={agent.id}
      aria-label={name}
      className="window-no-drag fixed z-30 right-0 bottom-0 top-[var(--band,0px)] w-[620px] max-[1499px]:w-[520px] max-[899px]:w-full bg-card border-l border-border-accent flex flex-col gap-[18px] px-8 pb-6 pt-[max(2rem,calc(env(titlebar-area-height,0px)+0.5rem))] overflow-y-auto motion-safe:animate-[detail-in_160ms_ease-out]"
    >
      <div className="shrink-0 flex items-start gap-3.5">
        <AgentMark name={name} orchestrator={agent.role === 'orchestrator'} size={24} />
        <div className="flex-1 min-w-0">
          <h2 className="truncate text-[26px] leading-[1.2] font-semibold text-foreground" title={name}>{name}</h2>
          <p className="mt-1 truncate font-mono text-[12px] leading-[1.6] text-text-muted" title={line}>{line}</p>
        </div>
        <StateMark state={stateOf(agent)} />
        <button type="button" aria-label="Close" onClick={onClose} className="w-8 h-8 shrink-0 flex items-center justify-center border border-border-accent text-text-secondary hover:text-foreground hover:bg-secondary transition-colors">
          <X aria-hidden className="w-4 h-4" />
        </button>
      </div>

      <p data-agent-says data-volatile title={says} className="shrink-0 line-clamp-3 text-[14px] leading-[1.45] text-text-secondary [overflow-wrap:anywhere]">{says}</p>

      <div className="shrink-0 flex flex-wrap gap-1.5">
        <Button variant="primary" onClick={() => actions.openChat(agent)}><MessageSquare aria-hidden className={ICON} />Open its chat</Button>
        <RunButton agent={agent} actions={actions} className="w-[120px] max-[1499px]:w-[86px]" />
        <Button onClick={() => actions.edit(agent)}><Pencil aria-hidden className={ICON} />Edit</Button>
        <Button onClick={() => actions.review(agent)}><GitCompare aria-hidden className={ICON} />Review</Button>
      </div>
      {problem && <p role="alert" className="shrink-0 text-[13.5px] text-text-secondary [overflow-wrap:anywhere]">{problem}</p>}

      <div className="shrink-0 pb-[18px] border-b border-border">
        <div ref={strip} role="tablist" aria-label={`Detail of ${name}`} onKeyDown={onTabKey} className="flex gap-0.5">
          {tabs.map(one => (
            <button
              key={one}
              type="button"
              role="tab"
              id={`${id}-${one}`}
              aria-selected={one === tab}
              aria-controls={`${id}-panel`}
              tabIndex={one === tab ? 0 : -1}
              onClick={() => setChosen(one)}
              className={`h-9 px-3.5 text-[14.5px] transition-colors ${one === tab ? 'bg-accent-dim text-accent-ink' : 'text-muted-foreground hover:text-foreground hover:bg-secondary'}`}
            >
              {DETAIL_TABS[one]}
            </button>
          ))}
        </div>
      </div>

      <div role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-${tab}`} className="flex-1 min-h-0">
        {tab === 'team' && <DetailTeam lead={agent} agents={agents} projects={projects} now={now} onOpen={onOpen} />}
        {tab === 'git' && <DetailGit folder={folder} />}
        {tab === 'memory' && <DetailFiles agent={agent} folder={folder} projects={projects} onBrowse={onBrowse} onChanged={onChanged} />}
        {tab === 'skills' && <DetailSkills agent={agent} onAdd={() => actions.edit(agent)} onChanged={onChanged} />}
        {tab === 'approvals' && <div className="-mx-[13px]"><AgentPermissionDecisions agentId={agent.id} /></div>}
      </div>
    </aside>
  );
}
