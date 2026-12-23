'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Folder, Plus } from 'lucide-react';
import { NewAgentDialog } from '@/components/NewAgentDialog';
import PermissionAskNotice from '@/components/PermissionAskNotice';
import { StateMark } from '@/components/NewShell/SidebarRow';
import { AgentMark, Button, LoadingPanel } from '@/components/ui';
import { projectNameOf, useChats } from '@/hooks/useChats';
import { useElectronAgents, useElectronFS } from '@/hooks/useElectron';
import { useProjectPrefs } from '@/hooks/useProjectPrefs';
import { useSetupFirst } from '@/hooks/useSetupFirst';
import { tildePath } from '@/lib/display-path';
import { asksOf, dayWords, homeLine, homeProject, homeTeam, homeTitle, othersThatAsk, type HomeAsk } from '@/lib/home';
import { ipcReason } from '@/lib/ipc-error';
import { agentHref } from '@/lib/open-agent';
import { countsOf, pathOf } from '@/lib/project-counts';
import { AskBand } from './ask-card';
import { HomeFocus } from './HomeFocus';
import { HomeRow } from './HomeRow';

const LAST = 'tars-home-project';
const lastShown = () => { try { return localStorage.getItem(LAST); } catch { return null; } };
const keepShown = (path: string) => { try { localStorage.setItem(LAST, path); } catch { /* it opens on the most recent project */ } };

/** What stands in the page's margins, so that its buttons end where an ask's do: the band of an ask is wider by its own padding. */
const MARGINS = 'px-7 max-[899px]:px-4';

const homeHref = (path: string) => `/home?path=${encodeURIComponent(path)}`;

function Ask({ ask, primary }: { ask: HomeAsk; primary: boolean }) {
  const router = useRouter();
  const mark = <AgentMark name={ask.name} orchestrator={ask.agent.role === 'orchestrator'} />;
  if (ask.kind === 'permission') {
    return <PermissionAskNotice agent={ask.agent} layout="card" card={{ mark, name: ask.name, what: ask.what, primary }} />;
  }
  return (
    <AskBand id={ask.agent.id} mark={mark} name={ask.name} what={ask.what} answers={
      <Button size="lg" variant={primary ? 'primary' : undefined} onClick={() => router.push(agentHref(ask.agent.id))}>{ask.kind === 'question' ? 'Answer' : 'Open'}</Button>
    }>
      {ask.text && <p title={ask.text} className="line-clamp-3 text-[15px] leading-[1.45] text-foreground [overflow-wrap:anywhere]">{ask.text}</p>}
    </AskBand>
  );
}

/** The page of one project's agents: who asks, the conversation with its orchestrator, and everybody else. */
export function HomePage() {
  const router = useRouter();
  const asked = useSearchParams().get('path');
  const { agents, isLoading, readError, refresh } = useElectronAgents();
  const { projects, isLoading: projectsLoading, openFolderDialog, refresh: refreshProjects } = useElectronFS();
  const { chats, at: readAt } = useChats();
  const { removed } = useProjectPrefs();
  // The moment the times are said at: the last listing's, or the page's opening before there is one.
  const [opened] = useState(() => Date.now());
  const at = readAt || opened;
  const [adding, setAdding] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  // A new Tars has nothing to show here: its setup assistant opens instead.
  const setup = useSetupFirst(!isLoading && !readError && agents.length === 0);
  const loading = isLoading || projectsLoading || setup;
  const paths = useMemo(() => [
    ...projects.filter(project => project.custom).map(project => project.path),
    ...agents.map(agent => agent.projectPath), ...(chats ?? []).map(chat => chat.projectPath),
  ].filter(path => path && !removed.includes(path)), [projects, agents, chats, removed]);
  const project = loading ? null : homeProject({ asked, last: lastShown(), paths, agents });
  useEffect(() => { if (project) keepShown(project); }, [project]);

  const listed = useMemo(() => chats ?? [], [chats]);
  const asks = useMemo(() => (project ? asksOf(agents, listed, project) : []), [agents, listed, project]);
  const others = useMemo(() => (project ? othersThatAsk(agents, listed, project) : []), [agents, listed, project]);
  const team = useMemo(() => (project ? homeTeam({ agents, chats: listed, projectPath: project, now: at }) : null), [agents, listed, project, at]);
  const agentOf = (id: string | undefined) => agents.find(agent => agent.id === id);

  const addProject = useCallback(async () => {
    setProblem(null);
    try {
      const picked = await openFolderDialog();
      if (!picked) return;
      const path = pathOf(picked);
      await window.electronAPI?.fs?.addCustomProject(path);
      await refreshProjects();
      router.push(homeHref(path));
    } catch (error) {
      setProblem(`Not added: ${ipcReason(error, 'the call failed').replace(/[.\s]+$/, '')}.`);
    }
  }, [openFolderDialog, refreshProjects, router]);

  const unread = !loading && !!readError && agents.length === 0;
  const counts = countsOf(agents, project ?? '');
  const day = dayWords(new Date(at));
  const title = loading || unread ? 'Home' : project ? homeTitle(counts) : 'No project yet.';
  const line = project && !unread ? homeLine(counts, agents, project, at) : '';
  const nobody = !!project && !unread && !agents.some(agent => pathOf(agent.projectPath) === project);
  const talkToTars = <Link href="/chat" className="h-10 px-4 inline-flex items-center border border-transparent text-[13.5px] font-medium text-muted-foreground hover:text-foreground hover:bg-secondary transition-colors">Talk to Tars</Link>;

  let action: ReactNode = null;
  if (project && !unread && !nobody) {
    action = team?.lead
      ? <Button onClick={() => router.push(`/chats?new=1&project=${encodeURIComponent(project)}`)}><Plus aria-hidden className="w-[15px] h-[15px]" />New chat</Button>
      : <Button onClick={() => setAdding(true)}><Plus aria-hidden className="w-[15px] h-[15px]" />Add an orchestrator</Button>;
  }

  return (
    <div data-home={project ?? ''} className="-mx-[26px] -my-[22px] h-[calc(100vh-var(--band,0px))] overflow-y-auto">
      <div className="min-h-full h-full max-[899px]:h-auto flex flex-col gap-8 max-[899px]:gap-3 pt-[52px] pr-[36px] pb-10 pl-[28px] max-[899px]:px-2 max-[899px]:pt-4 max-[899px]:pb-6 min-[2200px]:pt-16 min-[2200px]:pr-[68px] min-[2200px]:pb-14 min-[2200px]:pl-[52px]">
        <header className={`shrink-0 flex items-end gap-3 ${MARGINS}`}>
          <div className="flex-1 min-w-0 flex flex-col gap-2.5">
            <p data-volatile className="truncate font-mono text-[12px] text-text-muted max-[899px]:h-8 max-[899px]:pl-10 max-[899px]:leading-8" title={project ?? undefined}>{[project && projectNameOf(project), day].filter(Boolean).join(' · ')}</p>
            <h1 className="text-[44px] max-[899px]:text-[28px] leading-[1.1] font-semibold text-foreground">{title}</h1>
            {line && <p data-home-counts className="text-[17px] leading-[1.4] text-text-secondary">{line}</p>}
          </div>
          <div className="shrink-0">{action}</div>
        </header>

        {loading && <LoadingPanel what="Reading the agents" className="flex-1" />}

        {unread && (
          <div role="alert" className={`flex flex-col items-start gap-3 ${MARGINS}`}>
            <p className="text-[17px] text-foreground">Your agents could not be read.</p>
            <p className="font-mono text-[12px] text-text-muted [overflow-wrap:anywhere]">{readError}</p>
            <Button onClick={() => void refresh()}>Read again</Button>
          </div>
        )}

        {!loading && !unread && !project && (
          <div className={`flex items-center gap-3 ${MARGINS}`}>
            <Button variant="primary" onClick={() => void addProject()}>Add a project</Button>
            {talkToTars}
          </div>
        )}
        {nobody && project && (
          <div className={`flex flex-col items-start gap-6 ${MARGINS}`}>
            <p className="max-w-full truncate font-mono text-[13.5px] text-text-secondary" title={project}>{tildePath(project)}</p>
            <div className="flex items-center gap-3">
              <Button variant="primary" onClick={() => setAdding(true)}>Add an orchestrator</Button>
              {talkToTars}
            </div>
          </div>
        )}
        {problem && <p role="alert" className={`text-[14px] text-foreground ${MARGINS}`}>{problem}</p>}

        {(asks.length > 0 || others.length > 0) && (
          <div className="shrink-0 flex flex-col gap-2">
            {asks.map((ask, i) => <Ask key={ask.agent.id} ask={ask} primary={i === 0} />)}
            {others.map(other => (
              <div key={other.path} data-home-other={other.path} className="mx-7 max-[899px]:mx-4 h-12 flex items-center gap-2.5 border-y border-border">
                <Folder aria-hidden className="w-[15px] h-[15px] shrink-0 text-text-muted" />
                <span className="min-w-0 shrink-[2] truncate text-[14.5px] font-medium text-foreground">{other.name}</span>
                <StateMark state="asks" />
                <span className="flex-1 min-w-0 truncate text-[14px] text-text-secondary" title={other.title}>{other.title}{other.count > 1 ? ` and ${other.count - 1} more` : ''}</span>
                <Button size="sm" className="shrink-0 max-w-[40%]" onClick={() => router.push(homeHref(other.path))}><span className="min-w-0 truncate">Open {other.name}</span></Button>
              </div>
            ))}
          </div>
        )}

        {team && chats && !unread && !nobody && (
          <div className={`flex-1 min-h-[420px] flex gap-10 max-[899px]:flex-col max-[899px]:gap-3 ${MARGINS}`}>
            {team.main && (
              <div className="grid shrink-0 w-[500px] min-[1500px]:w-[640px] min-[2200px]:w-auto min-[2200px]:flex-1 max-[899px]:w-full max-[899px]:h-[420px]">
                <HomeFocus key={team.main.id} chat={team.main} lead={team.lead} chats={listed} />
              </div>
            )}
            <ul aria-label="Agents" className={`flex-1 min-w-0 min-[900px]:overflow-y-auto ${team.main ? 'min-[2200px]:flex-none min-[2200px]:w-[536px]' : ''}`}>
              {team.rows.map(row => <HomeRow key={row.id} row={row} agent={agentOf(row.kind === 'agent' ? row.agentId : row.chat.runner?.id)} now={at} />)}
            </ul>
          </div>
        )}
      </div>

      {adding && project && (
        <NewAgentDialog projectPath={project} orchestrator onClose={() => setAdding(false)} />
      )}
    </div>
  );
}
