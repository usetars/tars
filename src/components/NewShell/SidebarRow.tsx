'use client';

import { useEffect, useRef, useState } from 'react';
import type { HTMLAttributes, ReactNode, RefObject } from 'react';
import { createPortal } from 'react-dom';
import Link from 'next/link';
import { AlarmClock, CheckCheck, Ellipsis, Inbox, Pencil, Pin, Trash2 } from 'lucide-react';
import { Button, DialogShell, Menu, MenuItem, MenuRule, SubMenu, useNameTip } from '@/components/ui';
import type { ChatError, ChatView, ChatWorkItem } from '@/types/electron';
import { sectionOf } from '@/lib/chat-sections';
import { snoozeLabel, snoozeUntil, type SnoozeChoice } from '@/lib/chat-snooze';
import { deletedNotice, type DeletedNotice } from '@/lib/chat-deleted';
import { agentHref } from '@/lib/open-agent';
import type { RowState } from '@/lib/project-counts';
import type { AgentRowData, ChatRowData, SidebarRow } from '@/lib/sidebar-rows';
import { changeChat, isChatError, projectNameOf } from '@/hooks/useChats';

/**
 * One row of the sidebar, a chat's or an agent's, and what a chat's row can do (4.01, 4.04 to 4.07 of
 * design/b/shell-home.pen). A chat's actions sit behind the dots that take the place of its time on hover; Delete asks
 * in a dialog, and a refusal is under the row in the store's own words, the work out named.
 */

const INK: Record<RowState, { word: string; mark: string }> = {
  working: { word: 'text-status-running', mark: 'bg-status-running' },
  asks: { word: 'text-status-waiting', mark: 'bg-status-waiting' },
  error: { word: 'text-status-error', mark: 'bg-status-error' },
  waking: { word: 'text-text-muted', mark: 'bg-status-idle' },
  asleep: { word: 'text-text-muted', mark: 'border border-text-muted' },
  stopped: { word: 'text-text-muted', mark: 'border border-text-muted' },
  rest: { word: 'text-text-muted', mark: 'bg-status-idle' },
};

/** A state beside a name, its square and its word, as Home writes it. At rest it is idle. */
export function StateMark({ state }: { state: RowState }) {
  const word = state === 'rest' ? 'idle' : state === 'asks' ? 'asks you' : state;
  return (
    <span data-state={state} className={`shrink-0 flex items-center gap-1.5 font-mono text-[11.5px] ${INK[state].word}`}>
      <span aria-hidden className={`w-[7px] h-[7px] ${INK[state].mark}`} />
      {word}
    </span>
  );
}

const boxClass = (current: boolean, open = false) =>
  `flex flex-col justify-center gap-[3px] h-[54px] px-3 transition-colors focus-visible:-outline-offset-2 ${
    current ? 'bg-accent-dim' : open ? 'bg-secondary' : 'hover:bg-secondary group-hover:bg-secondary'
  }`;

/** What a row draws: its state's square, its name, its state or its time, and its line. */
function Face({ title, sub, state, word, dots = false }: { title: string; sub: string; state: RowState; word: string; dots?: boolean }) {
  const ink = INK[state];
  return (
    <>
      {/* The spaces between the parts are not drawn, but the link's name reads "Orion working claude", not "Orionworkingclaude". */}
      <span className="flex items-center gap-2.5 min-w-0">
        <span aria-hidden className={`w-[7px] h-[7px] shrink-0 ${ink.mark}`} />
        <span className="flex-1 min-w-0 truncate text-[14.5px] leading-[1.3] text-foreground">{title}</span>{' '}
        {word && <span className={`shrink-0 font-mono text-[11.5px] ${ink.word} ${dots ? 'group-hover:invisible group-focus-within:invisible' : ''}`}>{word}</span>}
      </span>{' '}
      <span className="pl-[17px] truncate font-mono text-[11.5px] leading-[1.3] text-text-muted">{sub}</span>
    </>
  );
}

export function AgentRow({ row }: { row: AgentRowData }) {
  return (
    <div data-chat-row className="group">
      <Link href={agentHref(row.agentId)} className={boxClass(false)}>
        <Face {...row} />
      </Link>
    </div>
  );
}

export const chatHref = (chatId: string) => `/chats?chat=${encodeURIComponent(chatId)}`;

/** A row of the folded sidebar (4.92 of design/b/shell-home.pen): its state's square alone, its name and state in a tip. */
export function RowDot({ href, title, state, word, current }: Pick<SidebarRow, 'title' | 'state' | 'word'> & { href: string; current: boolean }) {
  const { control, tip } = useNameTip<HTMLAnchorElement, HTMLAttributes<HTMLAnchorElement>>({}, title, word, true);
  return (
    <>
      <Link
        href={href}
        aria-current={current ? 'page' : undefined}
        className={`w-9 h-9 flex items-center justify-center transition-colors focus-visible:-outline-offset-2 ${current ? 'bg-accent-dim' : 'hover:bg-secondary'}`}
        {...control}
        aria-label={word ? `${title}, ${word}` : title}
      >
        <span aria-hidden className={`w-[7px] h-[7px] ${INK[state].mark}`} />
      </Link>
      {tip}
    </>
  );
}

/** Tars, the chat of every project, pinned first. */
export function TarsRow({ current }: { current: boolean }) {
  return (
    <div className="group">
      <Link href="/chat" aria-label="Tars, all projects" aria-current={current ? 'page' : undefined} className={boxClass(current)}>
        <Face title="Tars" sub="all projects" state="rest" word="" />
      </Link>
    </div>
  );
}

const SNOOZES: Array<{ choice: SnoozeChoice; label: string }> = [
  { choice: 'hour', label: 'For an hour' },
  { choice: 'tomorrow', label: 'Until tomorrow, 9:00' },
  { choice: 'monday', label: 'Until Monday, 9:00' },
];

const ICON = 'w-[15px] h-[15px] shrink-0';

/** What a chat's row can do. "Move to another project" goes between the inbox and Delete once a chat can move. */
function ChatMenu({ chat, title, at, anchor, onClose, onRename, onAskDelete, onRefused }: {
  chat: ChatView;
  title: string;
  /** When the listing was read (useChats). */
  at: number;
  anchor: RefObject<HTMLElement | null>;
  onClose: () => void;
  onRename: () => void;
  onAskDelete: () => void;
  onRefused: (error: ChatError) => void;
}) {
  const run = async (change: Parameters<typeof changeChat>[0]) => {
    onClose();
    const answer = await changeChat(change);
    if (isChatError(answer)) onRefused(answer);
  };
  const snoozed = sectionOf(chat, at) === 'Snoozed';

  return (
    <Menu anchor={anchor} align="right" width={260} label={`Actions for ${title}`} onClose={onClose}>
      <MenuItem icon={<Pin className={ICON} />} keyHint="P" onClick={() => void run(api => api.pin({ chatId: chat.id, pinned: !chat.pinned }))}>{chat.pinned ? 'Unpin' : 'Pin'}</MenuItem>
      <MenuItem icon={<Pencil className={ICON} />} keyHint="R" onClick={() => { onClose(); onRename(); }}>Rename</MenuItem>
      {snoozed
        ? <MenuItem icon={<AlarmClock className={ICON} />} keyHint="S" onClick={() => void run(api => api.snooze({ chatId: chat.id, until: null }))}>Unsnooze</MenuItem>
        : (
          <SubMenu icon={<AlarmClock className={ICON} />} keyHint="S" word="Snooze" label="Snooze until">
            {SNOOZES.map(({ choice, label }) => (
              <MenuItem
                key={choice}
                trailing={choice === 'hour' && <span aria-hidden className="shrink-0 font-mono text-[11.5px] text-text-muted">{snoozeLabel(snoozeUntil(choice, new Date()).toISOString(), new Date())?.replace('until ', '')}</span>}
                onClick={() => void run(api => api.snooze({ chatId: chat.id, until: snoozeUntil(choice, new Date()).toISOString() }))}
              >
                {label}
              </MenuItem>
            ))}
          </SubMenu>
        )}
      <MenuItem icon={<CheckCheck className={ICON} />} onClick={() => void run(api => api.settle({ chatId: chat.id, settled: !chat.settledAt }))}>{chat.settledAt ? 'Unsettle' : 'Settle'}</MenuItem>
      {!chat.inbox && <MenuItem icon={<Inbox className={ICON} />} onClick={() => void run(api => api.setInbox({ chatId: chat.id }))}>Make it the inbox</MenuItem>}
      <MenuRule />
      <MenuItem icon={<Trash2 className={ICON} />} danger keyHint="⌫" onClick={() => { onClose(); onAskDelete(); }}>Delete</MenuItem>
    </Menu>
  );
}

function workLine(item: ChatWorkItem): string {
  const who = item.workerName ?? item.workerId;
  if (item.state === 'queued' && item.queuedAt) {
    const at = new Date(item.queuedAt);
    if (!Number.isNaN(at.getTime())) return `${who}, queued since ${at.getHours()}:${String(at.getMinutes()).padStart(2, '0')}`;
  }
  return `${who}, ${item.state}`;
}

/** The question before a chat goes. Drawn in the body: the sidebar is under the page's own cards. */
function DeleteQuestion({ title, onCancel, onDelete }: { title: ReactNode; onCancel: () => void; onDelete: () => void }) {
  return createPortal(
    <DialogShell
      width={600}
      onClose={onCancel}
      title={title}
      subtitle="Its record goes and its number is not used again. Its transcripts stay on disk."
      footerRight={(
        <>
          <Button autoFocus onClick={onCancel}>Cancel</Button>
          <Button variant="danger" onClick={onDelete}>Delete</Button>
        </>
      )}
    />,
    document.body,
  );
}

export function ChatRow({ row, current, at, onDeleted }: {
  row: ChatRowData;
  current: boolean;
  at: number;
  onDeleted: (notice: DeletedNotice) => void;
}) {
  const { chat, title } = row;
  const [menuOpen, setMenuOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState(title);
  const [asking, setAsking] = useState(false);
  const [refused, setRefused] = useState<ChatError | null>(null);
  const area = useRef<HTMLDivElement>(null);
  const name = projectNameOf(chat.projectPath);

  // A click elsewhere, or Escape, puts away a refusal: it answers the last action, and trying it again shows it again.
  // On the click, not the press: a refusal gone at the press moves the rows under the pointer, and the click lands on another.
  const showing = refused !== null;
  useEffect(() => {
    if (!showing) return;
    const away = () => setRefused(null);
    const onClick = (event: MouseEvent) => {
      if (area.current && !event.composedPath().includes(area.current)) away();
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') away();
    };
    window.addEventListener('click', onClick);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('click', onClick);
      window.removeEventListener('keydown', onKey);
    };
  }, [showing]);

  const keepTitle = async () => {
    const typed = draft.trim();
    setRenaming(false);
    if (!typed || typed === title) return;
    const answer = await changeChat(api => api.rename({ chatId: chat.id, title: typed }));
    if (isChatError(answer)) setRefused(answer);
  };

  const remove = async () => {
    setAsking(false);
    const answer = await changeChat(api => api.delete({ chatId: chat.id }));
    if (isChatError(answer)) {
      setRefused(answer);
      return;
    }
    // The row goes with the chat: what stays of its runner is said by the list.
    const notice = deletedNotice(answer, { project: name, number: chat.number, title });
    if (notice) onDeleted(notice);
  };

  return (
    <div ref={area} data-chat-row className="group relative">
      {renaming ? (
        <div className="px-3 py-1.5">
          <input
            autoFocus
            aria-label={`Title of ${title}`}
            value={draft}
            onChange={event => setDraft(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter') void keepTitle();
              if (event.key === 'Escape') setRenaming(false);
            }}
            onBlur={() => setRenaming(false)}
            className="w-full h-8 bg-transparent border-b-2 border-primary text-[14.5px] text-foreground outline-none"
          />
          <p className="mt-1 truncate font-mono text-[11.5px] text-text-muted">{name} #{chat.number}</p>
        </div>
      ) : (
        <Link href={chatHref(chat.id)} aria-current={current ? 'page' : undefined} className={boxClass(current, menuOpen || showing)}>
          <Face {...row} dots />
        </Link>
      )}

      {!renaming && (
        <button
          type="button"
          aria-label={`Actions for ${title}`}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={() => {
            setRefused(null);
            setMenuOpen(open => !open);
          }}
          className={`absolute right-1.5 top-[3px] w-[26px] h-[26px] flex items-center justify-center text-text-secondary hover:text-foreground transition-opacity ${
            menuOpen ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100'
          }`}
        >
          <Ellipsis className="w-4 h-4" />
        </button>
      )}

      {menuOpen && (
        <ChatMenu
          chat={chat}
          title={title}
          at={at}
          anchor={area}
          onClose={() => setMenuOpen(false)}
          onRename={() => {
            setDraft(title);
            setRenaming(true);
          }}
          onAskDelete={() => setAsking(true)}
          onRefused={setRefused}
        />
      )}

      {asking && (
        <DeleteQuestion
          title={<span className="line-clamp-3 [overflow-wrap:anywhere]">Delete {name} #{chat.number}, {title}?</span>}
          onCancel={() => setAsking(false)}
          onDelete={() => void remove()}
        />
      )}

      {refused && (
        <div role="alert" className="pl-[29px] pr-3 pt-2 pb-2.5 flex flex-col gap-1">
          <p className="text-[13.5px] leading-[1.4] text-danger [overflow-wrap:anywhere]">{refused.reason}</p>
          {refused.tasks?.map(item => (
            <p key={`${item.workerId}-${item.ref ?? 'link'}`} className="font-mono text-[11.5px] text-text-muted [overflow-wrap:anywhere]">{workLine(item)}</p>
          ))}
        </div>
      )}
    </div>
  );
}
