'use client';

import { useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import Link from 'next/link';
import { ChevronDown, ChevronRight, Folder } from 'lucide-react';
import { Button, StatusSquare } from '@/components/ui';
import type { AgentStatus } from '@/types/electron';
import { workingLine } from '@/lib/chat-send';
import type { DeletedNotice } from '@/lib/chat-deleted';
import { searchRows, sidebarList, type ChatRowData, type SidebarProject, type SidebarRow } from '@/lib/sidebar-rows';
import { useChats } from '@/hooks/useChats';
import { useProjectPrefs } from '@/hooks/useProjectPrefs';
import { agentHref } from '@/lib/open-agent';
import { AgentRow, ChatRow, RowDot, TarsRow, chatHref } from './SidebarRow';

/**
 * The sidebar's list (4.01 to 4.03 and 4.47 of design/b/shell-home.pen): Tars and the pinned chats, the chats and agents
 * of each project, then Snoozed and Settled at its foot, folded until they are opened. A search takes its place, over
 * every row, those put away included. A deletion that leaves its runner's worktree on disk, or its uncommitted work on a
 * wip/ branch, says what stays and where above the list, until OK puts it away (src/lib/chat-deleted.ts). Folded (4.92),
 * the rows are their squares, a rule before each project; what is put away waits for the sidebar to be unfolded.
 */

function ProjectGroup({ project, current, children }: { project: SidebarProject; current: boolean; children: ReactNode }) {
  return (
    <section aria-label={project.name}>
      <div className="flex items-center h-9 pr-3">
        <Link
          href={`/project?path=${encodeURIComponent(project.path)}`}
          aria-current={current ? 'page' : undefined}
          className={`flex-1 min-w-0 h-full pl-3 flex items-center gap-2.5 text-[13.5px] font-semibold transition-colors ${current ? 'text-accent-ink' : 'text-text-secondary hover:text-foreground'}`}
        >
          <Folder aria-hidden className="w-[15px] h-[15px] shrink-0 text-text-muted" />
          <span className="truncate">{project.name}</span>
        </Link>
        <span aria-hidden className="shrink-0 font-mono text-[11.5px] text-text-muted">{project.rows.length}</span>
      </div>
      {project.empty ? <p className="pl-[29px] pr-3 pb-2 text-[13px] text-text-muted">{project.empty}</p> : children}
    </section>
  );
}

function FoldedSection({ name, count, children }: { name: string; count: number; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <section aria-label={name}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(was => !was)}
        className="w-full h-8 px-3 flex items-center gap-2 text-left text-[14px] text-text-secondary hover:text-foreground transition-colors"
      >
        {name}{' '}
        <span className="font-mono text-[11.5px] text-text-muted">{count}</span>
        <span className="flex-1" />
        <Chevron aria-hidden className="w-[15px] h-[15px] text-text-muted" />
      </button>
      {open && children}
    </section>
  );
}

export function SidebarList({ folded, agents, added, query, tarsCurrent, selectedChat, selectedProject }: {
  folded: boolean;
  agents: readonly AgentStatus[];
  /** The projects the user added, which show with nothing in them. */
  added: readonly string[];
  query: string;
  tarsCurrent: boolean;
  /** The chat and the project the page shows. */
  selectedChat: string | null;
  selectedProject: string | null;
}) {
  const { chats, at, limit } = useChats();
  const { hidden, removed } = useProjectPrefs();
  const [deleted, setDeleted] = useState<DeletedNotice | null>(null);
  const list = useMemo(() => (chats === null ? null : sidebarList({ chats, agents, added, without: [...hidden, ...removed], now: at })), [chats, agents, added, hidden, removed, at]);
  const found = useMemo(() => (list && query.trim() ? searchRows(list, query) : null), [list, query]);
  const working = chats?.length ? workingLine(limit) : null;

  if (folded) {
    const dotOf = (row: SidebarRow) => (
      <div key={row.id} data-chat-row>
        {row.kind === 'agent'
          ? <RowDot {...row} href={agentHref(row.agentId)} current={false} />
          : <RowDot {...row} href={chatHref(row.chat.id)} current={row.chat.id === selectedChat} />}
      </div>
    );
    return (
      <div className="flex-1 min-h-0 overflow-y-auto [scrollbar-width:none]">
        <section aria-label="Pinned" className="flex flex-col items-center gap-0.5">
          <RowDot href="/chat" title="Tars, all projects" state="rest" word="" current={tarsCurrent} />
          {list?.pinned.map(dotOf)}
        </section>
        {list?.projects.filter(project => project.rows.length > 0).map(project => (
          <section key={project.path} aria-label={project.name} className="flex flex-col items-center gap-0.5">
            <span aria-hidden className="w-6 h-px my-2.5 shrink-0 bg-border" />
            {project.rows.map(dotOf)}
          </section>
        ))}
      </div>
    );
  }

  const rowOf = (row: SidebarRow) => (row.kind === 'agent'
    ? <AgentRow key={row.id} row={row} />
    : <ChatRow key={row.id} row={row} current={row.chat.id === selectedChat} at={at} onDeleted={setDeleted} />);
  const away = (name: string, rows: ChatRowData[]) => rows.length > 0 && <FoldedSection name={name} count={rows.length}>{rows.map(rowOf)}</FoldedSection>;

  return (
    <>
      {deleted && (
        <div data-chat-deleted role="status" className="shrink-0 p-3 bg-card border border-border flex flex-col items-start gap-2">
          <p className="max-w-full break-words text-[13.5px] leading-[1.4] text-foreground">{deleted.text}</p>
          {deleted.saved && <p className="max-w-full break-words font-mono text-[11.5px] leading-[1.4] text-text-muted">{deleted.saved}</p>}
          <Button size="sm" onClick={() => setDeleted(null)}>OK</Button>
        </div>
      )}

      {/* How many chats work of the most this Mac runs (system:chatLimit). */}
      {working && !found && (
        <div data-chats-working className={`shrink-0 px-3 flex items-center gap-2 font-mono text-[11.5px] ${working.tone === 'running' ? 'text-status-running' : 'text-text-muted'}`}>
          <StatusSquare tone={working.tone} />
          {working.text}
        </div>
      )}

      {found ? (
        <div className="flex-1 min-h-0 overflow-y-auto">
          {found.length > 0 ? found.map(rowOf) : <p className="px-3 text-[13px] text-text-muted">No chat matches.</p>}
        </div>
      ) : (
        <>
          <div className="flex-1 min-h-0 overflow-y-auto">
            <section aria-label="Pinned">
              <h2 className="px-3 pt-1.5 pb-1 text-[13px] font-medium text-text-muted">Pinned</h2>
              <TarsRow current={tarsCurrent} />
              {list?.pinned.map(rowOf)}
            </section>
            {list?.projects.map(project => (
              <ProjectGroup key={project.path} project={project} current={project.path === selectedProject}>
                {project.rows.map(rowOf)}
              </ProjectGroup>
            ))}
          </div>
          {list && (list.snoozed.length > 0 || list.settled.length > 0) && (
            <div className="shrink-0 max-h-[45%] overflow-y-auto">
              {away('Snoozed', list.snoozed)}
              {away('Settled', list.settled)}
            </div>
          )}
        </>
      )}
    </>
  );
}
