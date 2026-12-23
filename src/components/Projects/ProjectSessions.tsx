'use client';

import { useEffect, useRef } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { Button, SegmentedControl } from '@/components/ui';
import { useSessionMessages, type PastSessions } from '@/hooks/useProjectSessions';
import { activeWords, notReadWords, sessionClis, sessionsShown, sessionTitle } from '@/lib/projects-page';
import { cliWord } from '@/lib/sidebar-rows';
import type { ProjectSession } from '@/types/electron';

const ALL = 'All';

/** The first messages of a session, under its row (8.08). */
function Messages({ session, sessionKey }: { session: ProjectSession | undefined; sessionKey: string }) {
  const read = useSessionMessages(sessionKey);
  const agent = session?.agent?.name ?? (session ? cliWord(session.provider) : '');
  const box = 'pt-3.5 pr-4 pb-3.5 pl-9 bg-card';
  if (!read) return <div data-session className={box} aria-busy="true" />;
  if ('error' in read) return <p data-session role="alert" className={`${box} text-[13.5px] text-text-secondary [overflow-wrap:anywhere]`}>{read.error}</p>;
  return (
    <div data-session className={`${box} flex flex-col gap-2.5`}>
      {read.messages.map((message, i) => {
        const who = message.from ?? (message.who === 'you' ? 'You' : agent);
        return (
          <div key={i} className="flex items-baseline gap-3">
            <span title={who} className={`w-20 shrink-0 truncate font-mono text-[12px] ${message.who === 'you' && !message.from ? 'text-accent-ink' : 'text-text-secondary'}`}>{who}</span>{' '}
            <span className="min-w-0 whitespace-pre-wrap text-[13.5px] leading-[1.45] text-foreground [overflow-wrap:anywhere]">{message.text}</span>
          </div>
        );
      })}
      {read.messages.length < read.total && <p className="font-mono text-[11.5px] text-text-muted">the first {read.messages.length} of {read.total}</p>}
    </div>
  );
}

function SessionRow({ session, open, now, onPress }: { session: ProjectSession; open: boolean; now: Date; onPress: () => void }) {
  const row = useRef<HTMLLIElement>(null);
  // Opened from the search, it may be far under the window's edge.
  useEffect(() => { if (open) row.current?.scrollIntoView({ block: 'nearest' }); }, [open]);
  const title = sessionTitle(session, now);
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <li ref={row} data-session-row={session.key}>
      <button
        type="button"
        aria-expanded={open}
        onClick={onPress}
        className={`w-full h-10 flex items-center gap-3 border-b border-border text-left transition-colors focus-visible:-outline-offset-2 ${open ? 'bg-bg-tertiary' : 'hover:bg-secondary'}`}
      >
        <Chevron aria-hidden className="w-[15px] h-[15px] shrink-0 text-text-muted" />
        <span title={title} className="min-w-0 truncate text-[14px] text-foreground">{title}</span>{' '}
        <span className="shrink-0 font-mono text-[12px] text-text-muted">{cliWord(session.provider)}</span>{' '}
        {session.agent && <span className="max-w-[160px] shrink-0 truncate text-[13.5px] text-text-secondary">{session.agent.name}</span>}
        <span className="flex-1" />{' '}
        <span className="w-[140px] shrink-0 text-right font-mono text-[13.5px] text-foreground">{session.messages !== null && `${session.messages} ${session.messages === 1 ? 'message' : 'messages'}`}</span>{' '}
        <span data-volatile className="w-[120px] shrink-0 text-right font-mono text-[13.5px] text-foreground">{activeWords(Date.parse(session.lastActiveAt), now)}</span>
      </button>
      {open && <Messages session={session} sessionKey={session.key} />}
    </li>
  );
}

/**
 * The past conversations of a project, whichever CLI kept them (8.07), and one opened to be read, never to be written in
 * (8.08). What is known shows at once, and says it while the rest is being read. A CLI Tars does not read is named; a
 * project with none says nothing of them.
 */
export function ProjectSessions({ past, open, now, onOpen }: { past: PastSessions; open: string | null; now: Date; onOpen: (key: string | null) => void }) {
  const { list, problem, cli, setCli, all, showAll } = past;
  const read = useSessionMessages(open && list && !list.sessions.some(session => session.key === open) ? open : null);

  if (problem) return <p role="alert" className="text-[13.5px] text-text-secondary [overflow-wrap:anywhere]">Not read: the sessions. {problem}</p>;
  const blank = !!list && !list.byProvider && !list.reading && !notReadWords(list);
  if (!list || (blank && !open)) return null;
  // One older than the listing, opened from the search: its row comes from its own reading.
  const old = read && 'session' in read ? read.session : undefined;
  const sessions = old ? [...list.sessions, old] : list.sessions;
  const clis = sessionClis(list.byProvider);
  const total = (list.byProvider ?? []).reduce((sum, one) => sum + one.count, 0);
  const { rows, more } = sessionsShown(sessions, { cli, all, open });
  const press = (key: string) => onOpen(key === open ? null : key);
  const lost = open !== null && !rows.some(row => row.key === open) && read && 'error' in read;

  return (
    <section aria-label="Sessions" className="flex flex-col gap-1">
      <div className="min-h-8 flex flex-wrap items-center gap-2">
        <h2 className="text-[15px] font-semibold text-foreground">Sessions</h2>
        <span className="font-mono text-[12px] text-text-muted">{total}</span>
        {list.reading && <span role="status" className="font-mono text-[12px] text-text-muted">still reading</span>}
        <span className="flex-1" />
        {clis.length > 0 && <SegmentedControl ariaLabel="Show the sessions of one CLI" options={[{ value: ALL, label: ALL }, ...clis]} value={cli ?? ALL} onChange={value => setCli(value === ALL ? null : value)} />}
      </div>
      {lost && <Messages session={undefined} sessionKey={open} />}
      <ul>
        {rows.map(session => <SessionRow key={session.key} session={session} open={session.key === open} now={now} onPress={() => press(session.key)} />)}
      </ul>
      {more > 0 && <div className="pt-2"><Button size="sm" onClick={showAll}>Show {more} more</Button></div>}
      {notReadWords(list) && <p className="text-[13px] text-text-muted [overflow-wrap:anywhere]">{notReadWords(list)}</p>}
    </section>
  );
}
