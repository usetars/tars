'use client';

import { useState } from 'react';
import type { ReactNode } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ChevronRight, FolderPlus, RotateCcw, TriangleAlert } from 'lucide-react';
import { AgentMark, BrandSpinner, Button } from '@/components/ui';
import { putKeptAway } from '@/hooks/useProjectPrefs';
import { tildePath } from '@/lib/display-path';
import { ipcReason } from '@/lib/ipc-error';
import { activeWords, projectsLine, workWord, type ProjectLine } from '@/lib/projects-page';
import type { ChatView } from '@/types/electron';
import { ProjectMenu, projectHref } from './ProjectMenu';
import { useBranches } from './useBranches';
import { useProjects } from './useProjects';

/** The two columns a narrow window has no room for (8.01 at 1200). */
const WIDE = 'max-[1499px]:hidden';
const NUMBER = 'w-24 max-[1499px]:w-[72px] shrink-0 text-right';
const MARKS = 6;

const INK = { working: 'text-status-running', asks: 'text-status-waiting', error: 'text-status-error' } as Record<string, string>;
const MARK = { working: 'bg-status-running', asks: 'bg-status-waiting', error: 'bg-status-error' } as Record<string, string>;

function Columns() {
  return (
    <div aria-hidden className="h-8 flex items-center gap-5 border-b border-border text-[12.5px] font-medium text-text-muted">
      <span className="flex-1 min-w-0">Project</span>
      <span className={`w-[140px] shrink-0 ${WIDE}`}>Team</span>
      <span className={`w-[120px] shrink-0 ${WIDE}`} />
      <span className={NUMBER}>Agents</span>
      <span className={NUMBER}>Chats</span>
      <span className="w-[120px] shrink-0 text-right">Last active</span>
      <span className="w-8 shrink-0" />
      <span className="w-[18px] shrink-0" />
    </div>
  );
}

function ProjectRow({ line, branch, chats, now, onProblem }: { line: ProjectLine; branch: string | undefined; chats: readonly ChatView[]; now: Date; onProblem: (problem: string | null) => void }) {
  const work = workWord(line.counts);
  const place = [tildePath(line.path), branch].filter(Boolean).join(' · ');
  const shown = line.team.length > MARKS ? line.team.slice(0, MARKS - 1) : line.team;
  return (
    <li data-project-row={line.path} className={`h-[84px] flex items-center gap-5 border-b border-border hover:bg-secondary transition-colors ${line.hidden ? 'opacity-50' : ''}`}>
      <Link href={projectHref(line.path)} className="flex-1 min-w-0 h-full flex items-center gap-5 focus-visible:-outline-offset-2">
        <span className="flex-1 min-w-0 flex flex-col gap-1.5">
          <span className="flex items-baseline gap-2.5 min-w-0">
            <span title={line.name} className={`min-w-0 truncate text-[20px] leading-[1.45] font-semibold tracking-[-0.015em] ${line.hidden ? 'text-text-muted' : 'text-foreground'}`}>{line.name}</span>{' '}
            {line.isDefault && <span className="shrink-0 font-mono text-[11.5px] text-accent-ink">default</span>}{' '}
            {line.hidden && <span className="shrink-0 font-mono text-[11.5px] text-text-muted">hidden</span>}
          </span>{' '}
          <span title={place} className="truncate font-mono text-[12px] text-text-muted">{place}</span>
        </span>{' '}
        <span className={`w-[140px] shrink-0 flex items-center gap-1.5 font-mono text-[12px] text-text-muted ${WIDE}`}>
          {shown.map(agent => <AgentMark key={agent.id} name={agent.name || agent.id} orchestrator={agent.role === 'orchestrator'} />)}
          {shown.length < line.team.length && `+${line.team.length - shown.length}`}
          {line.team.length === 0 && 'no agent'}
        </span>{' '}
        <span className={`w-[120px] shrink-0 ${WIDE}`}>
          {work.state
            ? <span className={`flex items-center gap-[7px] font-mono text-[11.5px] ${INK[work.state]}`}><span aria-hidden className={`w-[7px] h-[7px] ${MARK[work.state]}`} />{work.word}</span>
            : <span className="font-mono text-[12px] text-text-muted">{work.word}</span>}
        </span>{' '}
        <span className={`${NUMBER} font-mono text-[14px] text-foreground`}>{line.team.length}</span>{' '}
        <span className={`${NUMBER} font-mono text-[14px] text-foreground`}>{line.chats.length}</span>{' '}
        <span data-volatile className="w-[120px] shrink-0 truncate text-right font-mono text-[12px] text-text-muted">{activeWords(line.activeAt, now)}</span>
      </Link>
      <ProjectMenu line={line} chats={chats} on="row" onProblem={onProblem} />
      <ChevronRight aria-hidden className="w-[18px] h-[18px] shrink-0 text-text-muted" />
    </li>
  );
}

const Bar = ({ wide = false }: { wide?: boolean }) => <span className={`inline-block h-2.5 bg-card ${wide ? 'w-[72px]' : 'w-6'}`} />;

/** 8.04: what a project will look like, where there is none. */
function Ghosts() {
  return (
    <ul aria-hidden className="opacity-60">
      {[{ name: 'your-project', at: '~/projects/your-project · main' }, { name: 'another-one', at: '~/code/another-one · main' }].map(ghost => (
        <li key={ghost.name} className="h-[84px] flex items-center gap-5 border-b border-border text-border-accent">
          <span className="flex-1 min-w-0 flex flex-col gap-1.5">
            <span className="truncate text-[20px] leading-[1.45] font-semibold tracking-[-0.015em]">{ghost.name}</span>
            <span className="truncate font-mono text-[12px]">{ghost.at}</span>
          </span>
          <span className={`w-[140px] shrink-0 flex items-center gap-1.5 grayscale ${WIDE}`}><AgentMark name="A" /><AgentMark name="B" /></span>
          <span className={`w-[120px] shrink-0 ${WIDE}`} />
          <span className={NUMBER}><Bar /></span>
          <span className={NUMBER}><Bar /></span>
          <span className="w-[120px] shrink-0 text-right"><Bar wide /></span>
          <span className="w-8 shrink-0" />
          <span className="w-[18px] shrink-0" />
        </li>
      ))}
    </ul>
  );
}

/** Every project (8.01 to 8.06, 8.19 of design/b/projects.pen): its team, what it does, when it last did, and its page. */
export function ProjectsPage() {
  const router = useRouter();
  const { lines, chats, prefs, now, loading, claudeLoading, unread, retry, add } = useProjects();
  const { branches } = useBranches(lines.map(line => line.path));
  const [problem, setProblem] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);

  const waiting = !unread && (loading || claudeLoading);
  const addProject = async () => {
    setProblem(null);
    try {
      const path = await add();
      if (path) router.push(projectHref(path));
    } catch (error) {
      setProblem(`Not added: ${ipcReason(error, 'the call failed').replace(/[.\s]+$/, '')}.`);
    }
  };
  const again = async () => {
    setRetrying(true);
    await retry();
    setRetrying(false);
  };

  let body: ReactNode;
  if (unread) {
    body = (
      <div role="alert" className="p-6 flex items-center gap-3.5 border border-danger">
        <TriangleAlert aria-hidden className="w-[18px] h-[18px] shrink-0 text-danger" />
        <div className="flex-1 min-w-0 flex flex-col gap-1.5">
          <p className="text-[20px] leading-[1.45] font-semibold text-foreground">Could not read your projects</p>
          <p className="font-mono text-[12px] text-text-muted [overflow-wrap:anywhere]">{unread}</p>
        </div>
        <Button variant="primary" busy={retrying} onClick={() => void again()}><RotateCcw aria-hidden className="w-3.5 h-3.5" />Retry</Button>
      </div>
    );
  } else if (waiting) {
    body = (
      <div className="flex-1 flex flex-col items-center justify-center gap-4">
        <BrandSpinner label="Reading your projects" />
        <p className="text-[14.5px] text-text-secondary">Reading your projects</p>
      </div>
    );
  } else {
    body = (
      <div>
        <Columns />
        {lines.length === 0 ? <Ghosts /> : (
          <ul>
            {lines.map(line => <ProjectRow key={line.path} line={line} branch={branches[line.path]} chats={chats} now={new Date(now)} onProblem={setProblem} />)}
          </ul>
        )}
      </div>
    );
  }

  return (
    <div data-projects-page className="-mx-[26px] -my-[22px] h-[calc(100vh-var(--band,0px))] overflow-y-auto">
      <div className="min-h-full flex flex-col gap-6 pt-10 pb-8 pl-14 pr-16 max-[1199px]:pl-6 max-[1199px]:pr-6">
        <header className="flex items-end gap-3">
          <div className="flex-1 min-w-0 flex flex-col gap-1.5">
            <p data-projects-line className="h-[17px] truncate font-mono text-[12px] leading-[17px] text-text-muted">{!waiting && !unread && projectsLine(lines)}</p>
            <h1 className="text-[44px] leading-[1.1] font-semibold tracking-[-0.023em] text-foreground">Projects</h1>
          </div>
          <Button variant={unread ? 'secondary' : 'primary'} disabled={!!unread} onClick={() => void addProject()}><FolderPlus aria-hidden className="w-3.5 h-3.5" />Add a project</Button>
        </header>
        {prefs.kept.length > 0 && (
          <div role="status" className="px-3 py-2.5 bg-secondary border border-border flex items-start gap-2.5">
            <span aria-hidden className="mt-1.5 w-1.5 h-1.5 shrink-0 bg-status-waiting" />
            <div className="flex-1 min-w-0 flex flex-col gap-1 text-[12.5px] leading-[1.45] text-foreground [overflow-wrap:anywhere]">
              {prefs.kept.map(notice => <p key={notice.text}>{notice.text}{notice.saved && ` ${notice.saved}`}</p>)}
            </div>
            <Button size="sm" onClick={putKeptAway}>ok</Button>
          </div>
        )}
        {problem && <p role="alert" className="text-[13.5px] text-danger [overflow-wrap:anywhere]">{problem}</p>}
        {body}
      </div>
    </div>
  );
}
