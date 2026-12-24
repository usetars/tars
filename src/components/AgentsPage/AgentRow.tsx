'use client';

import { useRef, useState } from 'react';
import type { RefObject } from 'react';
import { AlarmClock, Ellipsis, GitCompare, LayoutTemplate, MessageSquare, Pencil, Play, Square, Trash2, UserRound } from 'lucide-react';
import { AgentMark, Button, Menu, MenuItem, MenuRule, SubMenu, useNameTip } from '@/components/ui';
import { wakeRefusedReason } from '@/app/agents/constants';
import { StateMark } from '@/components/NewShell/SidebarRow';
import { useClaudeAccounts } from '@/hooks/useClaudeAccounts';
import { AUTOMATIC, controlTitle, menuOptions, showsAccountControl } from '@/lib/claude-accounts';
import { agentSays } from '@/lib/home';
import { leadNote } from '@/lib/permission-decisions';
import { stateOf } from '@/lib/project-counts';
import { agentLine } from '@/lib/sidebar-rows';
import type { AgentStatus } from '@/types/electron';

const ICON = 'w-3.5 h-3.5 shrink-0';

export type AgentRun = 'stop' | 'wake' | 'start';

/**
 * What its button does: an agent that sleeps, or comes back, is woken; one that works is stopped. So is one at rest whose
 * terminal is open while its folder is missing: finding the folder again may wait for it (services/project-locate.ts).
 */
export function runOf(agent: AgentStatus): AgentRun {
  if (agent.waking || agent.status === 'asleep') return 'wake';
  if ((agent.pathMissing || agent.projectMissingSince) && (agent.cliRunning || agent.ptyId)) return 'stop';
  return agent.status === 'running' || agent.status === 'waiting' ? 'stop' : 'start';
}

const RUNS = {
  stop: { word: 'Stop', Icon: Square },
  wake: { word: 'Wake', Icon: AlarmClock },
  start: { word: 'Start', Icon: Play },
} as const;

/** What can be asked of an agent, from its row, its menu and its detail. */
export interface AgentActions {
  run: (agent: AgentStatus) => void;
  /** The agents a run was asked for and has not answered yet. */
  running: ReadonlySet<string>;
  openChat: (agent: AgentStatus) => void;
  edit: (agent: AgentStatus) => void;
  review: (agent: AgentStatus) => void;
  saveAsTemplate: (agent: AgentStatus) => void;
  remove: (agent: AgentStatus) => void;
}

/** Stop, Start or Wake, one width whatever the word. Without its folder it can still be stopped. */
export function RunButton({ agent, actions, size = 'md', className = '' }: { agent: AgentStatus; actions: Pick<AgentActions, 'run' | 'running'>; size?: 'sm' | 'md'; className?: string }) {
  const what = runOf(agent);
  const { word, Icon } = RUNS[what];
  return (
    <Button
      size={size}
      className={className}
      disabled={!!agent.waking || actions.running.has(agent.id)}
      disabledReason={what !== 'stop' && !!agent.pathMissing && `Its folder is gone: ${agent.projectPath}`}
      onClick={() => actions.run(agent)}
    >
      <Icon aria-hidden className={ICON} />{word}
    </Button>
  );
}

function AccountMenu({ agent, onDone }: { agent: AgentStatus; onDone: () => void }) {
  const { view, actions } = useClaudeAccounts();
  if (!showsAccountControl(view, agent)) return null;
  const now = new Date();
  const ink = { muted: 'text-text-muted', waiting: 'text-status-waiting', error: 'text-status-error' };
  return (
    <SubMenu icon={<UserRound aria-hidden className={ICON} />} word="Claude account" label={`Run ${agent.name || 'this agent'} on`} width={300}>
      {menuOptions(view, agent, now).map(option => (
        <MenuItem
          key={option.value}
          checked={(agent.claudeAccountPin ?? AUTOMATIC) === option.value}
          disabled={option.disabled}
          title={option.value === AUTOMATIC ? controlTitle(view, agent, now) : undefined}
          trailing={<span className={`shrink-0 font-mono text-[11.5px] ${ink[option.hintTone]}`}>{option.hint}</span>}
          onClick={() => { onDone(); void actions.setAgentAccount({ agentId: agent.id, accountId: option.value === AUTOMATIC ? null : option.value }); }}
        >
          {option.label}
        </MenuItem>
      ))}
    </SubMenu>
  );
}

function RowMenu({ agent, actions, anchor, onClose }: { agent: AgentStatus; actions: AgentActions; anchor: RefObject<HTMLDivElement | null>; onClose: () => void }) {
  const what = runOf(agent);
  const { word, Icon } = RUNS[what];
  const then = (action: (agent: AgentStatus) => void) => () => { onClose(); action(agent); };
  return (
    <Menu anchor={anchor} align="right" width={280} label={`Actions for ${agent.name || agent.id}`} onClose={onClose}>
      <MenuItem icon={<MessageSquare aria-hidden className={ICON} />} onClick={then(actions.openChat)}>Open its chat</MenuItem>
      <MenuItem icon={<Icon aria-hidden className={ICON} />} disabled={!!agent.waking || (what !== 'stop' && agent.pathMissing) || actions.running.has(agent.id)} onClick={then(actions.run)}>{word}</MenuItem>
      <MenuItem icon={<Pencil aria-hidden className={ICON} />} onClick={then(actions.edit)}>Edit</MenuItem>
      <MenuItem icon={<GitCompare aria-hidden className={ICON} />} trailing={agent.branchName && <span className="min-w-0 max-w-[120px] truncate font-mono text-[11.5px] text-text-muted">{agent.branchName}</span>} onClick={then(actions.review)}>Open in Review</MenuItem>
      <MenuItem icon={<LayoutTemplate aria-hidden className={ICON} />} onClick={then(actions.saveAsTemplate)}>Save as a template</MenuItem>
      <AccountMenu agent={agent} onDone={onClose} />
      <MenuRule />
      <MenuItem icon={<Trash2 aria-hidden className={ICON} />} danger onClick={then(actions.remove)}>Delete</MenuItem>
    </Menu>
  );
}

/**
 * An agent in the Agents page (7.35 of design/b/agents.pen): its mark, its name, its CLI, model and branch, what it does,
 * and at the right its state and what can be done. The row opens its detail; beside a detail the right end is under it,
 * so it is not there.
 */
export function AgentRow({ agent, open, beside, now, actions, onOpen }: {
  agent: AgentStatus;
  /** Its own detail is open. */
  open: boolean;
  /** A detail is open, this agent's or another's. */
  beside: boolean;
  now: Date;
  actions: AgentActions;
  onOpen: () => void;
}) {
  const [menu, setMenu] = useState(false);
  const area = useRef<HTMLDivElement>(null);
  const { control, tip } = useNameTip<HTMLButtonElement, { onClick: () => void }>({ onClick: () => setMenu(on => !on) }, `Actions for ${agent.name || agent.id}`);
  const state = stateOf(agent);
  const says = agentSays(agent, now);
  const line = agentLine(agent);
  // Its orchestrator, when it may answer the question in the person's place (BAC-906).
  const lead = agent.permissionAsk ? leadNote(agent.permissionAsk) : null;
  const failed = state === 'error' || agent.pathMissing || !!wakeRefusedReason(agent);
  const ink = failed ? 'text-status-error' : state === 'asks' ? 'text-status-waiting' : 'text-text-secondary';

  return (
    <li data-agent-card={agent.id} className={`flex items-center border-b border-border transition-colors ${open ? 'bg-secondary' : 'hover:bg-secondary'}`}>
      <button type="button" data-agent-open aria-expanded={open} onClick={onOpen} className="flex-1 min-w-0 h-16 px-3 flex items-center gap-3.5 text-left focus-visible:-outline-offset-2">
        <AgentMark name={agent.name || agent.id} orchestrator={agent.role === 'orchestrator'} />
        <span className="flex-1 min-w-0 flex flex-col">
          <span className="flex items-baseline gap-3 min-w-0">
            <span className="min-w-0 truncate text-[15px] leading-[1.6] font-semibold text-foreground" title={agent.name}>{agent.name || 'Unnamed agent'}</span>{' '}
            <span className="min-w-0 shrink-[2] truncate font-mono text-[12px] text-text-muted" title={line}>{line}</span>{' '}
            {agent.role === 'orchestrator' && <span className={`shrink-0 font-mono text-[11.5px] text-accent-ink ${beside ? 'max-[1499px]:hidden' : ''}`}>Orchestrator</span>}
          </span>{' '}
          <span className="flex items-baseline gap-2 min-w-0 text-[13.5px] leading-[1.6]">
            <span data-agent-says data-volatile className={`min-w-0 truncate ${ink}`} title={says}>{says}</span>{' '}
            {lead && <span data-ask-lead className="shrink-0 font-mono text-[11.5px] text-text-muted">{lead.kept ? 'taken back' : `${lead.name} answers it`}</span>}
          </span>
        </span>{' '}
        {!beside && <StateMark state={state} />}
      </button>
      {!beside && (
        <div ref={area} className="shrink-0 pr-3 flex items-center gap-2.5">
          <RunButton agent={agent} actions={actions} size="sm" className="w-[108px]" />
          <button type="button" aria-haspopup="menu" aria-expanded={menu} {...control} className={`w-8 h-8 flex items-center justify-center transition-colors ${menu ? 'bg-accent-dim text-accent-ink' : 'text-text-muted hover:text-foreground hover:bg-secondary'}`}>
            <Ellipsis aria-hidden className="w-4 h-4" />
          </button>
          {!menu && tip}
          {menu && <RowMenu agent={agent} actions={actions} anchor={area} onClose={() => setMenu(false)} />}
        </div>
      )}
    </li>
  );
}
