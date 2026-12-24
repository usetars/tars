'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ComponentProps } from 'react';
import { useRouter } from 'next/navigation';
import { Folder, LayoutTemplate, Plus, Users } from 'lucide-react';
import { DesktopRequiredMessage } from '@/components/AgentList';
import { AgentDetail } from '@/components/AgentsPage/AgentDetail';
import { AgentRow, runOf, type AgentActions } from '@/components/AgentsPage/AgentRow';
import { NameFilter, StateFilters } from '@/components/AgentsPage/Filters';
import { useStopAsk } from '@/components/AgentsPage/StopDialog';
import NewChatModal from '@/components/NewChatModal';
import type { CreationMode, EditAgentData } from '@/components/NewChatModal/types';
import { TemplatesManagerDialog } from '@/components/Templates/TemplatesManagerDialog';
import { useProjectTabOrder } from '@/components/TerminalsView/hooks/useProjectTabOrder';
import { Button, Dropdown, LoadingState, type DropdownOption } from '@/components/ui';
import { useClaude } from '@/hooks/useClaude';
import { isElectron, useElectronAgents, useElectronFS, useElectronSkills } from '@/hooks/useElectron';
import { useElectronTemplates } from '@/hooks/useElectronTemplates';
import { useSuperAgent } from '@/hooks/useSuperAgent';
import { agentCount, agentsInOrder, agentsLine, filterCounts, groupByProject, keepAgent, projectLabels, projectName, type AgentFilter } from '@/lib/agents-page';
import { agentDeletedNotice, type DeletedNotice } from '@/lib/chat-deleted';
import { tildePath } from '@/lib/display-path';
import { ipcReason } from '@/lib/ipc-error';
import { agentHref } from '@/lib/open-agent';
import { templateModeOf } from '@/lib/plan-mode';
import { useStore } from '@/store';
import type { AgentStatus } from '@/types/electron';

// The picker's "every project" row. Never a project: an agent's projectPath is absolute.
const ALL_PROJECTS = 'all';

type Submit = ComponentProps<typeof NewChatModal>['onSubmit'];
type Update = NonNullable<ComponentProps<typeof NewChatModal>['onUpdate']>;

const editDataOf = (agent: AgentStatus): EditAgentData => ({
  id: agent.id,
  name: agent.name,
  character: agent.character,
  projectPath: agent.projectPath,
  secondaryProjectPath: agent.secondaryProjectPath,
  skills: agent.skills,
  permissionMode: agent.permissionMode ?? (agent.skipPermissions ? 'auto' : 'normal'),
  effort: agent.effort,
  provider: agent.provider,
  model: agent.model,
  localModel: agent.localModel,
  branchName: agent.branchName,
  worktreePath: agent.worktreePath,
  obsidianVaultPaths: agent.obsidianVaultPaths,
  savedPrompt: agent.savedPrompt,
  role: agent.role,
  cliPath: agent.cliPath,
  endpointId: agent.endpointId,
  traces: agent.traces,
});

/** The moment the lines are said at, moved every half minute. */
function useNow(): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 30_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/**
 * Every agent, by project, and one agent's detail at the right (7.35 of design/b/agents.pen). A click on a row opens its
 * detail over the page's end, at the same address; its chat is in the Workspace.
 */
export default function AgentsPage() {
  const router = useRouter();
  const { agents, isLoading, isElectron: hasElectron, createAgent, updateAgent, startAgent, stopAgent, wakeAgent, removeAgent, refresh } = useElectronAgents();
  const { projects, openFolderDialog } = useElectronFS();
  const { installedSkills, refresh: refreshSkills } = useElectronSkills();
  const { create: createTemplate } = useElectronTemplates();
  const { data: claudeData } = useClaude();
  const { superAgent } = useSuperAgent({ agents });
  const requestReview = useStore(s => s.requestReview);
  const now = useNow();

  const [creating, setCreating] = useState<CreationMode | null>(null);
  const [templatesOpen, setTemplatesOpen] = useState(false);
  // What the form was opened on, as it was then: read again at each status, it would undo what is being typed.
  const [editing, setEditing] = useState<EditAgentData | null>(null);
  const [state, setState] = useState<AgentFilter>('all');
  const [query, setQuery] = useState('');
  const [projectPick, setProjectPick] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [running, setRunning] = useState<ReadonlySet<string>>(new Set());
  /** Why the last thing asked of an agent was refused. */
  const [refused, setRefused] = useState<{ id: string; text: string } | null>(null);
  // What stayed of the last agent deleted, until ok puts it away.
  const [deleted, setDeleted] = useState<DeletedNotice | null>(null);
  const list = useRef<HTMLDivElement>(null);

  // A project whose last agent is gone has nothing to show: the page goes back to every project, and the pick is
  // dropped, so it does not come back by itself with that project's next agent.
  const project = projectPick && agents.some(a => a.projectPath === projectPick) ? projectPick : null;
  if (projectPick && !project) setProjectPick(null);
  const opened = agents.find(a => a.id === openId) ?? null;

  // In the order of the Workspace's tabs, which is where it is changed.
  const paths = useMemo(() => [...new Set(agents.map(a => a.projectPath))], [agents]);
  const { orderedPaths } = useProjectTabOrder(paths);
  const groups = useMemo(
    () => groupByProject(agentsInOrder(agents).filter(agent => keepAgent(agent, { project, state, query })), orderedPaths),
    [agents, project, state, query, orderedPaths],
  );
  const counts = useMemo(() => filterCounts(agents, project), [agents, project]);
  const projectOptions: DropdownOption[] = useMemo(() => {
    const labels = projectLabels(orderedPaths);
    return [
      { value: ALL_PROJECTS, label: 'All projects', hint: agentCount(agents.length) },
      ...orderedPaths.map(path => ({ value: path, label: labels.get(path) ?? path, hint: agentCount(agents.filter(a => a.projectPath === path).length) })),
    ];
  }, [agents, orderedPaths]);
  const allProjects = useMemo(
    () => [...new Set([...orderedPaths, ...projects.filter(p => p.custom).map(p => p.path)])],
    [orderedPaths, projects],
  );
  const formProjects = useMemo(() => projects.map(p => ({ path: p.path, name: p.name })), [projects]);

  const close = useCallback(() => {
    setOpenId(null);
    setRefused(null);
    const row = openId && list.current?.querySelector<HTMLElement>(`[data-agent-card="${CSS.escape(openId)}"] [data-agent-open]`);
    if (row) row.focus();
  }, [openId]);
  const open = useCallback((id: string) => { setRefused(null); setOpenId(id); }, []);

  const submit: Submit = useCallback(async (projectPath, skills, prompt, model, worktree, character, name, secondaryProjectPath, permissionMode, provider, localModel, obsidianVaultPaths, effort, role, cliPath, endpoint) => {
    try {
      const picked = provider !== 'local' && model && model !== 'default' ? model : undefined;
      const agent = await createAgent({ projectPath, skills, worktree, character, name, secondaryProjectPath, permissionMode, effort, provider, model: picked, localModel, obsidianVaultPaths, role, cliPath, endpointId: endpoint?.endpointId ?? undefined, traces: endpoint?.traces });
      if (prompt) await startAgent(agent.id, prompt, { model: picked, provider, localModel });
      setCreating(null);
    } catch (error) {
      console.error('Failed to create agent:', error);
      // The dialog keeps what was typed and says why.
      return { error: ipcReason(error, 'no reason was given') };
    }
  }, [createAgent, startAgent]);

  const update: Update = useCallback(async (id, updates) => {
    try {
      const result = await updateAgent({ id, ...updates });
      if (!result?.success) return { error: result?.error || 'Tars did not save it' };
      setEditing(null);
    } catch (error) {
      console.error('Failed to update agent:', error);
      return { error: ipcReason(error, 'no reason was given') };
    }
  }, [updateAgent]);

  const run = useCallback(async (agent: AgentStatus) => {
    const what = runOf(agent);
    setRefused(null);
    setRunning(ids => new Set(ids).add(agent.id));
    try {
      if (what === 'stop') await stopAgent(agent.id);
      else if (what === 'start') await startAgent(agent.id, '');
      else {
        const result = await wakeAgent(agent.id);
        if (!result.success) throw new Error(result.error || 'no reason was given');
      }
    } catch (error) {
      console.error(`Failed to ${what} agent:`, error);
      const not = { stop: 'Not stopped', start: 'Not started', wake: 'Not woken' }[what];
      setRefused({ id: agent.id, text: `${not}: ${ipcReason(error, 'no reason was given').replace(/[.\s]+$/, '')}.` });
    } finally {
      setRunning(ids => { const left = new Set(ids); left.delete(agent.id); return left; });
    }
  }, [startAgent, stopAgent, wakeAgent]);

  // The only place an agent can be permanently deleted from. It kills the PTY, drops agents.json's only record of it, and
  // removes its worktree, after saving what it never committed on a wip/ branch (#312); a worktree holding what no
  // branch can carry, such as a .env, is kept. So the confirmation names the worktree and counts what is in it, and once
  // the agent is gone the page says what stayed and where, from agent:remove's answer.
  const remove = useCallback(async (agent: AgentStatus) => {
    const name = agent.name || 'this agent';
    let worktreeNote = '';
    if (agent.worktreePath && agent.branchName) {
      let dirtyCount: number | null = null;
      try {
        const res = await window.electronAPI?.review?.repo(agent.worktreePath);
        if (res?.success && res.summary) dirtyCount = res.summary.status.length;
      } catch {
        // Best effort: a worktree we cannot read still gets the generic warning.
      }
      const kept = `Commits on ${agent.branchName} are kept. A worktree holding what no branch can carry, such as a .env, is kept where it is.`;
      worktreeNote = dirtyCount
        ? `\n\nIts ${dirtyCount} uncommitted change${dirtyCount === 1 ? ' is' : 's are'} saved on a wip/ branch first, then its worktree ${agent.worktreePath} is removed. ${kept}`
        : `\n\nIts worktree ${agent.worktreePath} is removed. ${kept}`;
    }
    if (!window.confirm(`Delete "${name}"? This stops it and cannot be undone.${worktreeNote}`)) return;
    setRefused(null);
    try {
      const notice = agentDeletedNotice(await removeAgent(agent.id), name);
      if (notice) setDeleted(notice);
    } catch (error) {
      console.error('Failed to delete agent:', error);
      setRefused({ id: agent.id, text: `Not deleted: ${ipcReason(error, 'no reason was given').replace(/[.\s]+$/, '')}.` });
    }
  }, [removeAgent]);

  const saveAsTemplate = useCallback(async (agent: AgentStatus) => {
    // window.prompt throws in Electron renderers; confirm() works. The name can be edited afterwards in Templates.
    const name = agent.name?.trim() || `Agent ${agent.id.slice(0, 4)}`;
    if (!window.confirm(`Save "${name}" as a template? (You can rename it in Templates.)`)) return;
    const result = await createTemplate({
      displayName: name,
      description: `Saved from agent "${agent.name ?? ''}"`.trim(),
      icon: '📦',
      character: agent.character,
      provider: agent.provider,
      model: agent.model,
      localModel: agent.localModel,
      // A template keeps three modes: an agent in plan is saved as manual, the narrowest of them.
      permissionMode: templateModeOf(agent.permissionMode ?? (agent.skipPermissions ? 'auto' : 'normal')),
      effort: agent.effort,
      skills: agent.skills,
      obsidianVaultPaths: agent.obsidianVaultPaths,
      savedPrompt: agent.savedPrompt,
    });
    if (!result.success) alert(`Could not save template: ${result.error ?? 'unknown error'}`);
  }, [createTemplate]);

  const { run: runOnceAsked, asking: stopAsked, dialog: stopDialog } = useStopAsk(run);

  const actions: AgentActions = useMemo(() => ({
    run: runOnceAsked,
    running,
    openChat: agent => router.push(agentHref(agent.id)),
    edit: agent => setEditing(editDataOf(agent)),
    review: agent => requestReview({ project: agent.projectPath, repo: agent.worktreePath || agent.projectPath }),
    saveAsTemplate: agent => void saveAsTemplate(agent),
    remove: agent => void remove(agent),
  }), [runOnceAsked, running, router, requestReview, saveAsTemplate, remove]);

  if (!hasElectron && typeof window !== 'undefined') return <DesktopRequiredMessage />;
  if (isLoading && agents.length === 0) {
    return (
      <div className="flex items-center justify-center h-[60vh]">
        <LoadingState loading what="Still loading your agents…" detail="reading ~/.tars/agents.json" />
      </div>
    );
  }

  // The rows go up to the detail's edge, and nothing goes under it but the end of the filters.
  const gutter = opened ? 'pr-[620px] max-[1499px]:pr-[520px]' : 'pr-16 max-[1199px]:pr-6';
  return (
    <div data-agents-page className="-mx-[26px] -my-[22px] h-[calc(100vh-var(--band,0px))] overflow-y-auto overflow-x-hidden">
      <div className={`min-h-full flex flex-col gap-6 pt-10 pb-8 pl-14 max-[1199px]:pl-6 max-[899px]:pr-6 ${gutter}`}>
        <header className="shrink-0 flex flex-wrap items-end gap-3">
          <div className="flex-1 min-w-0 flex flex-col gap-1.5">
            <p data-agents-line className="truncate font-mono text-[12px] leading-[1.45] text-text-muted">{agentsLine(agents)}</p>
            <h1 className="text-[44px] leading-[1.1] font-semibold tracking-[-0.02em] text-foreground">Agents</h1>
          </div>
          {!opened && (
            <>
              <Button onClick={() => setTemplatesOpen(true)}><LayoutTemplate aria-hidden className="w-3.5 h-3.5" />Templates</Button>
              <Button onClick={() => setCreating('team')}><Users aria-hidden className="w-3.5 h-3.5" />New team</Button>
              {/* Behind Stop's question nothing is orange (8.50). */}
              <Button variant={stopAsked ? 'secondary' : 'primary'} onClick={() => setCreating('agent')}><Plus aria-hidden className="w-3.5 h-3.5" />New agent</Button>
            </>
          )}
        </header>

        <div data-agents-filters className="shrink-0 flex flex-wrap items-center gap-3">
          {/* Beside a detail it stays on its one line, its end under it. */}
          <div className={opened ? 'w-0' : ''}><StateFilters value={state} counts={counts} onChange={setState} /></div>
          {!opened && (
            <div className="ml-auto flex items-center gap-3">
              <NameFilter value={query} onChange={setQuery} />
              <Dropdown
                value={project ?? ALL_PROJECTS}
                options={projectOptions}
                onChange={value => setProjectPick(value === ALL_PROJECTS ? null : value)}
                align="right"
                searchable={projectOptions.length > 12}
                searchPlaceholder="filter projects"
                ariaLabel="Show the agents of one project"
                className="w-48 max-[1499px]:w-40"
              />
            </div>
          )}
        </div>

        {/* An agent deleted whose worktree or work stays: what, and where, until ok. */}
        {deleted && (
          <div data-agent-deleted role="status" className="shrink-0 px-3 py-2.5 bg-secondary border border-border flex items-start gap-2.5">
            <span className="mt-1.5 w-1.5 h-1.5 shrink-0 bg-status-waiting" />
            <div className="flex-1 min-w-0 flex flex-col gap-1 text-[12.5px] leading-[1.45] text-foreground">
              <p className="break-words">{deleted.text}</p>
              {deleted.saved && <p className="break-words">{deleted.saved}</p>}
            </div>
            <Button size="sm" onClick={() => setDeleted(null)}>ok</Button>
          </div>
        )}
        {refused && !opened && <p role="alert" className="shrink-0 text-[13.5px] text-text-secondary [overflow-wrap:anywhere]">{`${agents.find(a => a.id === refused.id)?.name || 'The agent'}: ${refused.text}`}</p>}

        <div ref={list} className="flex flex-col">
          {groups.map(group => (
            <section key={group.path} aria-label={projectName(group.path)}>
              <div className="h-10 pt-3 px-3 flex items-center gap-2.5" title={group.path}>
                <Folder aria-hidden className="w-[15px] h-[15px] shrink-0 text-text-muted" />
                <h2 className="shrink-0 max-w-[50%] truncate text-[13.5px] font-medium text-text-secondary">{projectName(group.path)}</h2>
                <span className="min-w-0 truncate font-mono text-[11.5px] text-text-muted">{tildePath(group.path)}</span>
                {!opened && <span className="ml-auto shrink-0 font-mono text-[11.5px] text-text-muted">{agentCount(group.agents.length)}</span>}
              </div>
              <ul>
                {group.agents.map(agent => (
                  <AgentRow key={agent.id} agent={agent} open={agent.id === openId} beside={!!opened} now={now} actions={actions} onOpen={() => (agent.id === openId ? close() : open(agent.id))} />
                ))}
              </ul>
            </section>
          ))}
          {groups.length === 0 && (
            <div className="flex flex-col items-start gap-4 px-3 py-6">
              <p className="text-[17px] text-text-secondary">{agents.length === 0 ? 'No agent yet' : 'No agent matches'}</p>
              {agents.length > 0 && <Button onClick={() => { setState('all'); setQuery(''); setProjectPick(null); }}>Clear filters</Button>}
            </div>
          )}
        </div>
      </div>

      {opened && (
        <AgentDetail
          key={opened.id}
          agent={opened}
          agents={agents}
          projects={allProjects}
          now={now}
          actions={actions}
          problem={refused?.id === opened.id ? refused.text : null}
          onOpen={open}
          onClose={close}
          onBrowse={isElectron() ? openFolderDialog : undefined}
          onChanged={() => void refresh()}
        />
      )}

      {stopDialog}
      <NewChatModal
        open={creating !== null}
        onClose={() => setCreating(null)}
        onSubmit={submit}
        projects={formProjects}
        onBrowseFolder={isElectron() ? openFolderDialog : undefined}
        installedSkills={installedSkills}
        allInstalledSkills={claudeData?.skills || []}
        onRefreshSkills={refreshSkills}
        onManageTemplates={() => setTemplatesOpen(true)}
        existingSuperAgent={superAgent}
        initialMode={creating ?? 'agent'}
      />
      <NewChatModal
        open={editing !== null}
        onClose={() => setEditing(null)}
        onSubmit={submit}
        onUpdate={update}
        editAgent={editing}
        projects={formProjects}
        onBrowseFolder={isElectron() ? openFolderDialog : undefined}
        installedSkills={installedSkills}
        allInstalledSkills={claudeData?.skills || []}
        onRefreshSkills={refreshSkills}
        initialStep={1}
      />
      <TemplatesManagerDialog open={templatesOpen} onClose={() => setTemplatesOpen(false)} />
    </div>
  );
}
