'use client';

import { useCallback, useState } from 'react';
import type { ReactNode } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { FolderX, GitBranch, LayoutGrid, Plus, RefreshCw, SquarePen, Users } from 'lucide-react';
import { runOf, RunButton, type AgentActions } from '@/components/AgentsPage/AgentRow';
import { NewAgentDialog } from '@/components/NewAgentDialog';
import { StateMark } from '@/components/NewShell/SidebarRow';
import ProjectSetup from '@/components/ProjectSetup';
import { AgentMark, BrandSpinner, Button, useNameTip } from '@/components/ui';
import type { useElectronAgents } from '@/hooks/useElectron';
import { useProjectSessions } from '@/hooks/useProjectSessions';
import { tildePath } from '@/lib/display-path';
import { ipcReason } from '@/lib/ipc-error';
import { agentHref } from '@/lib/open-agent';
import { countsOf, stateOf } from '@/lib/project-counts';
import { activeTile, agentsNote, chatsNote, foundWhen, sessionsTile, teamSays } from '@/lib/projects-page';
import { agentLine, type SidebarRow } from '@/lib/sidebar-rows';
import { flat } from '@/lib/stop-line';
import type { AgentStatus } from '@/types/electron';
import { ProjectMenu, projectHref, RemoveDialog } from './ProjectMenu';
import { ProjectSessions } from './ProjectSessions';
import { ProjectsPage } from './ProjectsPage';
import { TeamDialog } from './TeamDialog';
import { useBranches } from './useBranches';
import { useProjects } from './useProjects';

/** Starts, wakes or stops an agent, and says why it could not. */
function useRun({ startAgent, stopAgent, wakeAgent }: ReturnType<typeof useElectronAgents>, onProblem: (problem: string | null) => void): Pick<AgentActions, 'run' | 'running'> {
  const [running, setRunning] = useState<ReadonlySet<string>>(new Set());
  const run = useCallback(async (agent: AgentStatus) => {
    const what = runOf(agent);
    onProblem(null);
    setRunning(ids => new Set(ids).add(agent.id));
    try {
      if (what === 'stop') await stopAgent(agent.id);
      else if (what === 'start') await startAgent(agent.id, '');
      else {
        const answer = await wakeAgent(agent.id);
        if (!answer.success) throw new Error(answer.error || 'no reason was given');
      }
    } catch (error) {
      const not = { stop: 'Not stopped', start: 'Not started', wake: 'Not woken' }[what];
      onProblem(`${agent.name || 'The agent'}: ${not}: ${ipcReason(error, 'no reason was given').replace(/[.\s]+$/, '')}.`);
    } finally {
      setRunning(ids => { const left = new Set(ids); left.delete(agent.id); return left; });
    }
  }, [startAgent, stopAgent, wakeAgent, onProblem]);
  return { run: agent => void run(agent), running };
}

function Tile({ name, large, small }: { name: string; large: string; small: string }) {
  return (
    <div data-project-tile={name} className="flex-1 min-w-0 px-4 py-3.5 flex flex-col gap-1 border border-border">
      <span className="truncate text-[12.5px] leading-[1.45] font-medium text-text-muted">{name}</span>{' '}
      <span className="h-[41px] truncate text-[28px] leading-[41px] font-semibold tracking-[-0.018em] text-foreground">{large}</span>{' '}
      <span title={small} className="truncate font-mono text-[11.5px] leading-[1.45] text-text-muted">{small}</span>
    </div>
  );
}

function Head({ name, count, children }: { name: string; count: number; children?: ReactNode }) {
  return (
    <div className="h-8 flex items-center gap-2">
      <h2 className="text-[15px] font-semibold text-foreground">{name}</h2>
      <span className="font-mono text-[12px] text-text-muted">{count}</span>
      <span className="flex-1" />
      {children}
    </div>
  );
}

function Member({ agent, actions, now }: { agent: AgentStatus; actions: Pick<AgentActions, 'run' | 'running'>; now: Date }) {
  const state = stateOf(agent);
  const says = teamSays(agent, now);
  const line = agentLine(agent);
  const ink = state === 'error' || agent.pathMissing ? 'text-status-error' : state === 'asks' ? 'text-status-waiting' : 'text-text-secondary';
  return (
    <li data-team-member={agent.id} className="h-[60px] flex items-center gap-3 border-b border-border">
      <Link href={agentHref(agent.id)} className="group flex-1 min-w-0 h-full flex items-center gap-3 focus-visible:-outline-offset-2">
        <AgentMark name={agent.name || agent.id} orchestrator={agent.role === 'orchestrator'} />
        <span className="flex-1 min-w-0 flex flex-col gap-0.5">
          <span className="flex items-baseline gap-2.5 min-w-0">
            <span title={agent.name} className="min-w-0 truncate text-[14.5px] leading-[1.45] font-semibold text-foreground group-hover:underline">{agent.name || agent.id}</span>{' '}
            <span title={line} className="min-w-0 shrink-[2] truncate font-mono text-[11.5px] text-text-muted">{line}</span>
          </span>{' '}
          <span data-volatile title={says} className={`truncate text-[13px] leading-[1.45] ${ink}`}>{says}</span>
        </span>{' '}
        <StateMark state={state} />
      </Link>
      <RunButton agent={agent} actions={actions} size="sm" className="w-[108px] shrink-0" />
    </li>
  );
}

function ChatRow({ row, agent, now }: { row: SidebarRow; agent: AgentStatus | undefined; now: Date }) {
  const said = flat(agent?.checkpoint?.line) || flat(agent?.currentTask);
  const at = row.kind === 'chat' ? row.chat.lastActivityAt : agent?.restSince ?? agent?.statusSince;
  return (
    <li>
      <Link data-project-chat href={row.kind === 'chat' ? `/chats?chat=${encodeURIComponent(row.chat.id)}` : agentHref(row.agentId)} className="group h-12 flex items-center gap-3 border-b border-border focus-visible:-outline-offset-2">
        <AgentMark name={row.title} orchestrator={agent?.role === 'orchestrator'} />
        <span title={row.title} className="max-w-[60%] shrink-0 truncate text-[14.5px] font-semibold text-foreground group-hover:underline">{row.title}</span>{' '}
        <span data-volatile title={said} className="flex-1 min-w-0 truncate text-[13.5px] text-text-secondary">{said}</span>{' '}
        <span data-volatile className="shrink-0 font-mono text-[11.5px] text-text-muted">{foundWhen(Date.parse(at ?? ''), now)}</span>
      </Link>
    </li>
  );
}

/** 8.13: what a team and its chats will look like. */
function Ghosts({ rows }: { rows: ReadonlyArray<[mark: string, name: string, line: string]> }) {
  return (
    <ul aria-hidden className="opacity-60">
      {rows.map(([mark, name, line]) => (
        <li key={name} className="h-[60px] flex items-center gap-3 border-b border-border text-border-accent">
          <AgentMark name={mark} className="grayscale" />
          <span className="text-[14.5px] font-semibold">{name}</span>
          <span className="font-mono text-[11.5px]">{line}</span>
        </li>
      ))}
    </ul>
  );
}

/** One project (8.07 to 8.18 of design/b/projects.pen): its team, its chats, and what the CLIs keep of the past. `?path=` names it. */
export function ProjectPage() {
  const router = useRouter();
  const params = useSearchParams();
  const asked = params.get('path');
  const session = params.get('session');
  const { lines, lineOf, fleet, chats, now: at, loading, unread, retry, addFolder } = useProjects();
  const line = asked ? lineOf(asked) : loading ? null : lines[0] ?? null;
  const { branches, read: readBranch } = useBranches(line ? [line.path] : []);
  const past = useProjectSessions(line?.path ?? null);
  const [problem, setProblem] = useState<string | null>(null);
  const [dialog, setDialog] = useState<'team' | 'orchestrator' | 'remove' | null>(null);
  const actions = useRun(fleet, setProblem);
  const again = useNameTip<HTMLButtonElement, { onClick: () => void }>({ onClick: () => { if (line) void readBranch(line.path); } }, 'Read the branch again');

  if (!line) return loading ? null : <ProjectsPage />;
  const now = new Date(at);
  const branch = branches[line.path];
  const led = line.team.some(agent => agent.role === 'orchestrator');
  const canChat = !line.missing && (led || loading);
  const active = activeTile(line.activeAt, now);
  const gone = () => router.push('/projects');
  const openSession = (key: string | null) => router.replace(`${projectHref(line.path)}${key ? `&session=${encodeURIComponent(key)}` : ''}`, { scroll: false });
  const agentOf = (row: SidebarRow) => fleet.agents.find(agent => agent.id === (row.kind === 'agent' ? row.agentId : row.chat.runner?.id));

  return (
    <div data-project-page={line.path} className="-mx-[26px] -my-[22px] h-[calc(100vh-var(--band,0px))] overflow-y-auto">
      <div className="min-h-full flex flex-col gap-7 pt-10 pb-8 pl-14 pr-16 max-[1199px]:pl-6 max-[1199px]:pr-6">
        <header className="flex flex-col gap-2.5">
          <div className="flex items-end gap-3 max-[899px]:flex-wrap">
            <div className="flex-1 min-w-0 max-[899px]:basis-full flex flex-col items-start gap-1.5">
              <Link href="/projects" className="font-mono text-[12px] leading-[17px] text-text-muted hover:text-foreground transition-colors">Projects</Link>
              <h1 title={line.name} className="max-w-full truncate text-[44px] leading-[1.1] font-semibold tracking-[-0.023em] text-foreground">{line.name}</h1>
            </div>
            <Button disabled={line.missing} onClick={() => setDialog('team')}><Users aria-hidden className="w-3.5 h-3.5" />Edit team</Button>
            <ProjectMenu line={line} chats={chats} on="page" onProblem={setProblem} onRemoved={gone} />
            <Button
              variant={canChat ? 'primary' : 'secondary'}
              disabledReason={!canChat && (line.missing ? `Its folder is gone: ${line.path}` : 'This project has no orchestrator yet.')}
              onClick={() => router.push(`/chats?new=1&project=${encodeURIComponent(line.path)}`)}
            >
              <SquarePen aria-hidden className="w-3.5 h-3.5" />New chat
            </Button>
          </div>
          <div className="min-h-8 flex items-center gap-2 font-mono text-[12.5px] text-text-secondary">
            <span title={line.path} className="min-w-0 truncate">{tildePath(line.path)}</span>
            {branch && (
              <>
                <span aria-hidden className="text-[11.5px] text-text-muted">·</span>
                <GitBranch aria-hidden className="w-3.5 h-3.5 shrink-0 text-text-muted" />
                <span title={branch} className="min-w-0 truncate">{branch}</span>
                <button type="button" {...again.control} className="w-8 h-8 shrink-0 flex items-center justify-center hover:text-foreground hover:bg-secondary transition-colors"><RefreshCw aria-hidden className="w-4 h-4" /></button>
                {again.tip}
              </>
            )}
            {line.isDefault && <><span aria-hidden className="text-[11.5px] text-text-muted">·</span><span className="shrink-0 text-[12px] text-accent-ink">default</span></>}
          </div>
        </header>

        {problem && <p role="alert" className="text-[13.5px] text-danger [overflow-wrap:anywhere]">{problem}</p>}
        {loading ? (
          <div className="flex-1 flex flex-col items-center justify-center gap-3">
            <BrandSpinner label={`Reading ${line.name}`} />
            <p className="text-[14.5px] text-text-secondary">Reading {line.name}</p>
          </div>
        ) : unread ? (
          <div role="alert" className="flex flex-col items-start gap-3">
            <p className="text-[17px] text-foreground">Your agents could not be read.</p>
            <p className="font-mono text-[12px] text-text-muted [overflow-wrap:anywhere]">{unread}</p>
            <Button onClick={() => void retry()}>Read again</Button>
          </div>
        ) : (
          <>
            <div className="flex gap-3">
              <Tile name="Agents" large={`${line.team.length}`} small={agentsNote(countsOf(line.team, line.path))} />
              <Tile name="Chats" large={`${line.chats.length}`} small={chatsNote({ open: line.chats.length, snoozed: line.snoozed, settled: line.settled })} />
              <Tile name="Sessions" {...sessionsTile(past.list?.byProvider ?? (past.list && !past.list.reading ? [] : undefined))} />
              <Tile name="Last active" {...active} />
            </div>

            {line.missing && (
              <div data-project-missing role="alert" className="py-3 flex items-center gap-3 border-y border-danger">
                <FolderX aria-hidden className="w-[18px] h-[18px] shrink-0 text-danger" />
                <p className="flex-1 min-w-0 text-[15px] font-semibold text-foreground [overflow-wrap:anywhere]">{tildePath(line.path)} is missing</p>
                <Button onClick={() => setDialog('remove')}>Remove the project</Button>
              </div>
            )}

            <div className="flex max-[1499px]:flex-col gap-10 max-[1499px]:gap-7">
              <section aria-label="Team" className="flex-1 min-w-0 flex flex-col gap-1.5">
                <Head name="Team" count={line.team.length}>
                  {!led && !line.missing && <Button size="sm" variant="primary" onClick={() => setDialog('orchestrator')}><Plus aria-hidden className="w-3.5 h-3.5" />Add an orchestrator</Button>}
                </Head>
                {line.team.length === 0
                  ? <Ghosts rows={[['Lyra', 'Lyra', 'claude · Opus 5.5'], ['Writer', 'Writer', 'opencode · Default'], ['Reviewer', 'Reviewer', 'codex · gpt-5.3']]} />
                  : <ul>{line.team.map(agent => <Member key={agent.id} agent={agent} actions={actions} now={now} />)}</ul>}
              </section>
              <section aria-label="Chats" className="flex-1 min-w-0 flex flex-col gap-1">
                <Head name="Chats" count={line.chats.length}>
                  {line.team.length > 0 && (
                    <Link href="/" className="h-8 pl-3 flex items-center gap-2 text-[13px] font-medium text-text-secondary hover:text-foreground transition-colors"><LayoutGrid aria-hidden className="w-3.5 h-3.5" />Workspace</Link>
                  )}
                </Head>
                {line.chats.length === 0
                  ? line.team.length === 0 && <Ghosts rows={[['Lyra', 'Weekly plan', 'chat · Opus 5.5'], ['Writer', 'Reading list', 'chat · Sonnet 5'], ['Reviewer', 'Meeting notes', 'chat · Opus 5.5']]} />
                  : <ul>{line.chats.map(row => <ChatRow key={row.id} row={row} agent={agentOf(row)} now={now} />)}</ul>}
              </section>
            </div>

            <ProjectSessions key={line.path} past={past} open={session} now={now} onOpen={openSession} />

            {!line.missing && (
              <ProjectSetup
                key={line.path}
                projectPath={line.path}
                agents={fleet.agents}
                tracked={line.added || line.team.length > 0}
                onAddToTars={() => addFolder(line.path)}
              />
            )}
          </>
        )}
      </div>
      {dialog === 'team' && <TeamDialog line={line} fleet={fleet} onClose={() => setDialog(null)} />}
      {dialog === 'orchestrator' && <NewAgentDialog projectPath={line.path} orchestrator onClose={() => { setDialog(null); void fleet.refresh(); }} />}
      {dialog === 'remove' && <RemoveDialog line={line} chats={chats} onClose={() => setDialog(null)} onRemoved={gone} />}
    </div>
  );
}
