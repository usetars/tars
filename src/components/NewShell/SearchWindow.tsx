'use client';

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ComponentType, KeyboardEvent } from 'react';
import { Bot, FileText, History, LayoutGrid, MessageSquare, PanelLeft, Search, Settings, SquarePen } from 'lucide-react';
import { AgentMark, SegmentedControl } from '@/components/ui';
import { projectNameOf, useChats } from '@/hooks/useChats';
import { useElectronAgents, useElectronFS } from '@/hooks/useElectron';
import { useFileSearch } from '@/hooks/useFileSearch';
import { useMessageSearch, useSessionSearch } from '@/hooks/useKeptSearch';
import { useProjectPrefs } from '@/hooks/useProjectPrefs';
import { countWord, filesFound, messagesFound, messagesWord, paletteGroups, PALETTE_TABS, sessionsFound, sessionsWord, stepTo, type PaletteFound, type PaletteGroup, type PaletteOpen, type PaletteTab } from '@/lib/palette';
import { notRead } from '@/lib/projects-page';
import { sidebarList } from '@/lib/sidebar-rows';
import { rendererPlatform } from '@/lib/terminal-keys';
import { FOOT_PAGES, MORE_MENU, PAGE_KEYS } from './more-pages';

type Icon = ComponentType<{ className?: string }>;

const KIND: Record<PaletteFound['kind'], Icon> = { chat: MessageSquare, agent: Bot, page: LayoutGrid, action: SquarePen, file: FileText, message: MessageSquare, session: History };
/** A page keeps the icon it has at the foot or under More. */
const OWN: Record<string, Icon> = {
  ...Object.fromEntries([...FOOT_PAGES.map(page => [`page:${page.href}`, page.icon]), ...MORE_MENU.map(entry => [`page:${entry.id}`, entry.icon])]),
  'action:new-agent': Bot,
  'action:settings': Settings,
  'action:fold-sidebar': PanelLeft,
};

const KEY = 'h-5 min-w-5 px-1.5 inline-flex items-center justify-center border border-border-accent font-mono text-[11.5px] text-text-secondary';

const digitOf = (open: { href: string } | { card: string }) =>
  Object.entries(PAGE_KEYS).find(([, to]) => ('href' in to ? 'href' in open && open.href === to.href : 'card' in open && open.card === to.card))?.[0];

/** Every page, the foot's then More's, each with the digit that opens it. */
const pagesFor = (mac: boolean) => {
  const keyed = (open: { href: string } | { card: string }) => {
    const digit = digitOf(open);
    return digit && (mac ? `⌘${digit}` : `Ctrl ${digit}`);
  };
  return [
    ...FOOT_PAGES.map(page => ({ id: page.href, label: page.label, open: { href: page.href }, keys: keyed({ href: page.href }), first: true })),
    ...MORE_MENU.map(entry => {
      const open = entry.own ? { href: entry.route } : { card: entry.id };
      return { id: entry.id, label: entry.label, open, keys: keyed(open) };
    }),
  ];
};

/**
 * The search over the app (4.43 to 4.45 of design/b/shell-home.pen, the tabs of 4.75, 8.29 of design/b/projects.pen), opened by Cmd+K: what was typed
 * keeps the focus wherever the window is pressed, the arrows choose, Enter opens. `onOpen` answers why a result did not
 * open, or null.
 */
export function SearchWindow({ folded, onOpen, onClose }: { folded: boolean; onOpen: (open: PaletteOpen) => Promise<string | null>; onClose: () => void }) {
  const [query, setQuery] = useState('');
  const [tab, setTab] = useState<PaletteTab>('everything');
  const [chosen, setChosen] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [opened] = useState(() => Date.now());
  const [mac] = useState(() => rendererPlatform() === 'darwin');
  const listId = useId();
  const box = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const { chats, at } = useChats();
  const { agents } = useElectronAgents();
  const { projects } = useElectronFS();
  const { removed } = useProjectPrefs();

  const list = useMemo(
    () => sidebarList({ chats: chats ?? [], agents, added: projects.filter(p => p.custom).map(p => p.path), without: removed, now: at || opened }),
    [chats, agents, projects, removed, at, opened],
  );
  const pages = useMemo(() => pagesFor(mac), [mac]);
  const inFiles = tab === 'files';
  /** The window's own lists answer at once; the files, the messages and the sessions are asked of main. */
  const ofMain = tab === 'files' || tab === 'messages' || tab === 'sessions';
  const files = useFileSearch(inFiles ? query : '', list.projects.map(project => project.path));
  const said = useMessageSearch(tab === 'messages' ? query : '');
  const past = useSessionSearch(tab === 'sessions' ? query : '');

  const typed = query.trim();
  const asked = ofMain ? typed.length >= 2 : typed.length > 0;
  const answered = { files: files.query === typed || list.projects.length === 0, messages: said.query === typed && !(said.answer?.available && said.answer.filling && said.answer.hits.length === 0), sessions: past.query === typed && !(past.answer?.reading && past.answer.total === 0) };
  const reading = asked && ofMain && !answered[tab];
  const { groups, word } = useMemo((): { groups: PaletteGroup[]; word: string } => {
    if (tab === 'everything' || tab === 'chats') {
      const { groups, count } = paletteGroups({ query, tab, list, agents, pages, settingsKeys: mac ? '⌘,' : '', sidebar: { folded, keys: mac ? '⌘B' : 'Ctrl ⇧ S' } });
      return { groups, word: countWord(count) };
    }
    if (!asked || reading) return { groups: [], word: '' };
    if (tab === 'files') {
      const found = filesFound(files.answers, typed);
      return { groups: found.length > 0 ? [{ head: 'Files', found }] : [], word: countWord(found.length, files.more) };
    }
    const now = new Date(at || opened);
    if (tab === 'messages') {
      const hits = said.answer?.hits ?? [];
      return { groups: hits.length > 0 ? [{ head: 'Messages', found: messagesFound(hits, chats ?? [], now) }] : [], word: said.answer?.available ? messagesWord(hits) : '' };
    }
    return { groups: sessionsFound(past.answer?.sessions ?? [], now), word: past.answer ? `${sessionsWord(past.answer.total)}${past.answer.reading ? ', still reading' : ''}` : '' };
  }, [tab, query, typed, asked, reading, list, agents, pages, mac, folded, files, said, past, chats, at, opened]);

  const all = groups.flatMap(group => group.found);
  const ids = all.map(found => found.id);
  const active = ids.includes(chosen ?? '') ? chosen : ids[0] ?? null;
  // By its place: a file's own id is its path, and an element's id holds no space.
  const rowId = (id: string) => `${listId}${ids.indexOf(id)}`;
  const activeRow = active === null ? undefined : rowId(active);

  // Closed, the focus goes back where it was, unless what was opened took it.
  useEffect(() => {
    const before = document.activeElement;
    return () => {
      if (before instanceof HTMLElement && before.isConnected && (!document.activeElement || document.activeElement === document.body)) before.focus();
    };
  }, []);
  // Open, it has the keys: a page behind that takes the focus gives it back.
  useEffect(() => {
    const onFocus = (event: FocusEvent) => { if (!box.current?.contains(event.target as Node)) field.current?.focus(); };
    document.addEventListener('focusin', onFocus);
    return () => document.removeEventListener('focusin', onFocus);
  }, []);
  useEffect(() => {
    if (activeRow) document.getElementById(activeRow)?.scrollIntoView({ block: 'nearest' });
  }, [active, activeRow]);

  const open = async (found: PaletteFound | undefined) => {
    if (!found) return;
    setProblem(null);
    setProblem(await onOpen(found.open));
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // The keys of an accent or of a Japanese word being made are the field's.
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      // Not also the card's under it.
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key === 'Tab') {
      const stops = [...event.currentTarget.querySelectorAll<HTMLElement>('input, button')];
      const last = event.shiftKey ? stops[0] : stops[stops.length - 1];
      if (document.activeElement !== last) return;
      event.preventDefault();
      (event.shiftKey ? stops[stops.length - 1] : stops[0]).focus();
      return;
    }
    if (!(event.target instanceof HTMLInputElement)) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setChosen(stepTo(ids, active, event.key === 'ArrowDown' ? 1 : -1));
    } else if (event.key === 'Enter') {
      event.preventDefault();
      void open(all.find(found => found.id === active));
    }
  };

  let unread: string[] = [];
  if (asked && !reading) {
    if (inFiles) unread = files.unread.map(projectNameOf);
    if (tab === 'messages' && !said.answer?.available) unread = ['the messages'];
    if (tab === 'sessions') unread = past.answer ? notRead(past.answer) : ['the sessions'];
  }
  // Where nothing at all could be read, nobody knows whether it matches.
  const blind = (tab === 'messages' && !said.answer?.available) || (tab === 'sessions' && !past.answer);
  const nothing = asked && !reading && !blind && (ofMain || chats !== null) ? `Nothing matches "${typed}".` : null;

  return (
    <div className="fixed inset-0 z-[90] bg-scrim motion-safe:animate-[fade-in_120ms_ease-out]" onMouseDown={onClose}>
      <div
        ref={box}
        role="dialog"
        data-search
        aria-modal="true"
        aria-label="Search"
        onMouseDown={event => {
          event.stopPropagation();
          // A press on anything but the field would take the focus from it, and the keys with it.
          if (event.target !== field.current) event.preventDefault();
        }}
        onKeyDown={onKeyDown}
        className="absolute top-[min(110px,8vh)] left-1/2 -translate-x-1/2 w-[720px] max-w-[calc(100vw-48px)] max-h-[calc(100vh-min(110px,8vh)-24px)] flex flex-col bg-card border border-border-accent"
      >
        <div className="shrink-0 h-14 px-[18px] flex items-center gap-3 border-b border-primary">
          <Search aria-hidden className="w-[18px] h-[18px] shrink-0 text-text-secondary" />
          <input
            ref={field}
            autoFocus
            role="combobox"
            aria-label="Search chats, agents, pages and files"
            aria-expanded={all.length > 0}
            aria-controls={listId}
            aria-activedescendant={activeRow}
            aria-autocomplete="list"
            placeholder="Search chats, agents, pages, files"
            value={query}
            onChange={event => { setQuery(event.target.value); setChosen(null); setProblem(null); }}
            className="flex-1 min-w-0 bg-transparent text-[18px] text-foreground placeholder:text-text-muted outline-none"
          />
          <button type="button" aria-label="Close the search" onClick={onClose} className={`${KEY} shrink-0 hover:text-foreground transition-colors`}>esc</button>
        </div>

        <div className="shrink-0 px-3 py-2.5 flex items-center gap-2">
          <SegmentedControl ariaLabel="What to search" options={PALETTE_TABS} value={tab} onChange={next => { setTab(next); setChosen(null); setProblem(null); }} />
          <span className="flex-1" />
          <span role="status" className="shrink-0 font-mono text-[11.5px] text-text-muted">{reading ? 'searching' : asked ? word : ''}</span>
        </div>

        <div id={listId} role="listbox" aria-label="Results" className="min-h-0 overflow-y-auto px-1.5 pb-1.5">
          {groups.map(group => (
            <div key={group.id ?? group.head} role="group" aria-label={group.head}>
              {tab !== 'messages' && <p aria-hidden className="h-7 px-2.5 flex items-center text-[12px] font-medium text-text-muted">{group.head}</p>}
              {group.found.map(found => {
                const on = found.id === active;
                const Glyph = OWN[found.id] ?? KIND[found.kind];
                return (
                  <div
                    key={found.id}
                    id={rowId(found.id)}
                    role="option"
                    aria-selected={on}
                    // The pointer's move, not its place: rows that scroll or change under it choose nothing.
                    onMouseMove={() => { if (!on) setChosen(found.id); }}
                    onClick={() => void open(found)}
                    className={`cursor-pointer ${found.excerpt ? 'px-3 py-2.5 flex flex-col gap-1.5 border-b border-border' : 'h-10 px-3 flex items-center gap-3'} ${on ? 'bg-accent-dim' : ''}`}
                  >
                    {found.excerpt ? (
                      <>
                        <span className="flex items-center gap-2.5 min-w-0">
                          <AgentMark name={found.note} />
                          <span title={found.title} className="min-w-0 truncate text-[14px] font-medium text-foreground">{found.title}</span>{' '}
                          <span title={found.note} className="min-w-0 shrink-[2] truncate font-mono text-[11.5px] text-text-muted">{found.note}</span>{' '}
                          <span className="ml-auto shrink-0 font-mono text-[11.5px] text-text-muted">{found.when}</span>
                        </span>{' '}
                        <span className="text-[13.5px] leading-[1.45] text-text-secondary [overflow-wrap:anywhere]">
                          {found.excerpt.map((part, i) => (part.marked ? <mark key={i} className="px-[3px] bg-accent-dim font-medium text-accent-ink">{part.text}</mark> : <span key={i}>{part.text}</span>))}
                        </span>
                      </>
                    ) : (
                      <>
                        <Glyph className={`w-4 h-4 shrink-0 ${on ? 'text-accent-ink' : 'text-text-secondary'}`} />
                        <span title={found.title} className={`min-w-0 truncate text-[14.5px] ${on ? 'text-accent-ink' : 'text-foreground'}`}>{found.title}</span>{' '}
                        <span title={found.note} className="ml-auto max-w-[55%] shrink-0 truncate font-mono text-[11.5px] text-text-muted">{found.note}</span>
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          ))}
        </div>
        {groups.length === 0 && nothing && <p className="px-[18px] pt-3 pb-6 text-[15px] text-text-secondary [overflow-wrap:anywhere]">{nothing}</p>}
        {unread.length > 0 && <p className="shrink-0 px-[18px] pb-3 text-[13px] text-text-muted [overflow-wrap:anywhere]">Not read: {unread.join(', ')}.</p>}
        {problem && <p role="alert" className="shrink-0 px-[18px] pb-3 text-[13.5px] text-danger [overflow-wrap:anywhere]">{problem}</p>}

        <div aria-hidden className="shrink-0 h-10 px-4 flex items-center gap-1.5 border-t border-border font-mono text-[11.5px] text-text-muted">
          <span className={KEY}>↑</span><span className={KEY}>↓</span>move<span className={KEY}>↵</span>open
          <span className="flex-1" />
          {mac ? '⌘K' : 'Ctrl K'}
        </div>
      </div>
    </div>
  );
}
