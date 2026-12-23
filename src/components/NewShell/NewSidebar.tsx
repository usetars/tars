'use client';

import { Fragment, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import type { ComponentType, HTMLAttributes } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { ArrowDownToLine, CalendarClock, Ellipsis, FolderPlus, LayoutGrid, Search, Settings, SquareKanban, SquarePen, X } from 'lucide-react';
import { Brand } from '@/components/Brand';
import { Menu, MenuItem, MenuRule, useDisabledReason, useNameTip, type DisabledReason } from '@/components/ui';
import { useWhatsNewBadge } from '@/hooks/useWhatsNewBadge';
import { useAppPathname } from '@/hooks/useAppPathname';
import { useElectronAgents, useElectronFS } from '@/hooks/useElectron';
import { shellPlaceFor, type ShellPlace } from '@/lib/new-shell';
import { rendererPlatform } from '@/lib/terminal-keys';
import { useStore } from '@/store';
import { MORE_MENU, type MorePageId } from './more-pages';
import { SidebarList } from './SidebarList';
import { hoverEnd, hoverStart } from '@/lib/prefetch-on-hover';

type Icon = ComponentType<{ className?: string }>;

/** The pages of the row at the foot. Home comes first in it, once it has its page. */
const PAGES: Array<{ place: ShellPlace; href: string; label: string; icon: Icon; digit: string }> = [
  { place: 'dashboard', href: '/', label: 'Workspace', icon: LayoutGrid, digit: '1' },
  { place: 'kanban', href: '/kanban', label: 'Kanban', icon: SquareKanban, digit: '3' },
  { place: 'schedules', href: '/crons', label: 'Schedules', icon: CalendarClock, digit: '4' },
];

const footClass = (current: boolean, open = false) =>
  `relative w-9 h-9 shrink-0 flex items-center justify-center transition-colors ${
    current ? 'bg-accent-dim text-accent-ink' : open ? 'bg-secondary text-foreground' : 'text-text-muted hover:bg-secondary hover:text-foreground'
  }`;
const headClass = 'window-no-drag w-8 h-8 flex items-center justify-center text-text-muted hover:text-foreground transition-colors aria-disabled:opacity-40 aria-disabled:cursor-not-allowed';

/** A page's icon, its name and the keys that open it in a tip. */
function PageLink({ page, current, keys }: { page: (typeof PAGES)[number]; current: boolean; keys: string }) {
  const { control, tip } = useNameTip<HTMLAnchorElement, HTMLAttributes<HTMLAnchorElement>>({}, page.label, keys);
  return (
    <>
      <Link href={page.href} aria-current={current ? 'page' : undefined} className={footClass(current)} {...control}>
        <page.icon aria-hidden className="w-[18px] h-[18px]" />
      </Link>
      {tip}
    </>
  );
}

/** An action drawn as an icon alone, its name in a tip, or why it is greyed. */
function IconButton({ name, icon: Glyph, className, disabledReason, onClick, ...hover }: {
  name: string;
  icon: Icon;
  className: string;
  disabledReason?: DisabledReason;
  onClick: () => void;
  onPointerEnter?: () => void;
  onPointerLeave?: () => void;
}) {
  const props = { ...hover, onClick };
  const named = useNameTip<HTMLButtonElement, HTMLAttributes<HTMLButtonElement>>(props, name);
  const greyed = useDisabledReason<HTMLButtonElement, HTMLAttributes<HTMLButtonElement>>({ ...props, 'aria-label': name }, disabledReason);
  const { control, tip } = disabledReason ? greyed : named;
  return (
    <>
      <button type="button" className={className} {...control}>
        <Glyph aria-hidden className="w-[18px] h-[18px]" />
      </button>
      {tip}
    </>
  );
}

/** Whether a "/" typed there is a character and not the search's key: a field, a terminal, an open dialog. */
const takesText = (target: EventTarget | null) =>
  target instanceof HTMLElement && (target.isContentEditable || !!target.closest('input, textarea, select, [role="dialog"], [role="menu"]'));

function SearchBox({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey || takesText(e.target)) return;
      e.preventDefault();
      field.current?.focus();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  return (
    <label className="shrink-0 h-10 px-0.5 flex items-center gap-2.5 border-b border-field focus-within:border-primary transition-colors">
      <Search aria-hidden className="w-4 h-4 shrink-0 text-text-muted" />
      <input
        ref={field}
        type="text"
        role="searchbox"
        aria-label="Search chats"
        placeholder="Search chats"
        value={value}
        onChange={e => onChange(e.target.value)}
        onKeyDown={e => {
          if (e.key !== 'Escape') return;
          e.preventDefault();
          onChange('');
          field.current?.blur();
        }}
        className="flex-1 min-w-0 bg-transparent text-[14.5px] text-foreground placeholder:text-text-muted outline-none"
      />
      {value
        ? <button type="button" aria-label="Clear the search" onClick={() => onChange('')} className="shrink-0 w-6 h-6 flex items-center justify-center text-text-muted hover:text-foreground"><X aria-hidden className="w-3.5 h-3.5" /></button>
        : <span aria-hidden className="shrink-0 font-mono text-[11.5px] text-text-muted">/</span>}
    </label>
  );
}

/** The list, with the chat and the project the page shows as its current rows. */
function List({ place, ...rest }: { place: ShellPlace | null } & Pick<Parameters<typeof SidebarList>[0], 'agents' | 'added' | 'query'>) {
  const params = useSearchParams();
  return (
    <SidebarList
      {...rest}
      tarsCurrent={place === 'tars'}
      selectedChat={place === 'chat' ? params.get('chat') : null}
      selectedProject={place === 'projects' ? params.get('path') : null}
    />
  );
}

/**
 * The 3.0.0 sidebar, 264 wide (4.01 to 4.08 of design/b/shell-home.pen): a project or a chat to add, the search, the
 * chats and agents by project, and the pages as icons at its foot, More and Settings with them.
 */
export default function NewSidebar({ onOpenPage }: { onOpenPage: (id: MorePageId) => void }) {
  const place = shellPlaceFor(useAppPathname());
  const whatsNewHasNew = useWhatsNewBadge();
  const { vaultUnreadCount, pendingUpdateVersion, setUpdateBannerDismissed } = useStore();
  const [moreOpen, setMoreOpen] = useState(false);
  const moreButton = useRef<HTMLButtonElement>(null);
  const [query, setQuery] = useState('');
  const router = useRouter();
  const { agents } = useElectronAgents();
  const { projects, openFolderDialog, refresh } = useElectronFS();
  const added = useMemo(() => projects.filter(project => project.custom).map(project => project.path), [projects]);
  // A chat is with a project's orchestrator: with none in any project, New chat has nothing to make.
  const canMakeChat = agents.some(agent => agent.role === 'orchestrator' && !!agent.projectPath);
  const [windows, setWindows] = useState(false);
  useEffect(() => setWindows(rendererPlatform() === 'win32'), []);

  const addProject = async () => {
    try {
      const picked = await openFolderDialog();
      if (!picked) return;
      const path = picked.replace(/[\\/]+$/, '') || picked;
      await window.electronAPI?.fs?.addCustomProject(path);
      await refresh();
      router.push(`/project?path=${encodeURIComponent(path)}`);
    } catch (error) {
      console.error('Failed to add a project:', error);
    }
  };

  const more = useNameTip<HTMLButtonElement, HTMLAttributes<HTMLButtonElement>>({ onClick: () => setMoreOpen(open => !open) }, 'More');

  return (
    <aside aria-label="Sidebar" className="fixed left-0 top-0 h-screen w-[264px] px-3 pt-6 bg-background flex flex-col gap-4 z-50">
      <div className="window-drag shrink-0 h-9 pl-3 flex items-center">
        <Brand markClassName="w-[19px] h-[19px]" wordmarkClassName="text-[22px] font-semibold tracking-[-0.02em] text-foreground" gapClassName="gap-3" />
        <span className="flex-1" />
        <span className="flex items-center gap-[11px]">
          <IconButton name="Add a project" icon={FolderPlus} className={headClass} onClick={() => void addProject()} />
          <IconButton
            name="New chat"
            icon={SquarePen}
            className={headClass}
            disabledReason={canMakeChat ? undefined : 'A chat is with the orchestrator of a project, and no project has one yet.'}
            onClick={() => router.push('/chats?new=1')}
          />
        </span>
      </div>

      <SearchBox value={query} onChange={setQuery} />

      <Suspense fallback={<div className="flex-1" />}>
        <List place={place} agents={agents} added={added} query={query} />
      </Suspense>

      {/* Only while there is one to install. */}
      {pendingUpdateVersion && (
        <button
          onClick={() => setUpdateBannerDismissed(false)}
          title={`Update to ${pendingUpdateVersion}`}
          className="shrink-0 h-10 px-3 flex items-center gap-2.5 bg-accent-dim text-accent-ink text-[13.5px]"
        >
          <ArrowDownToLine aria-hidden className="w-[15px] h-[15px] shrink-0" />
          <span className="truncate">Update to {pendingUpdateVersion}</span>
        </button>
      )}

      {/* Tars Cloud's account goes here, above the pages, once the app has one. */}
      <nav aria-label="Main menu" className="shrink-0 h-[60px] flex items-center gap-0.5 border-t border-border">
        {PAGES.map(page => (
          <PageLink key={page.href} page={page} current={place === page.place} keys={windows ? `Ctrl ${page.digit}` : `⌘${page.digit}`} />
        ))}
        <button ref={moreButton} type="button" aria-haspopup="menu" aria-expanded={moreOpen} className={footClass(false, moreOpen)} {...more.control}>
          <Ellipsis aria-hidden className="w-[18px] h-[18px]" />
          {whatsNewHasNew && <span aria-hidden className="absolute top-1 right-1 w-1.5 h-1.5 bg-primary" />}
        </button>
        {!moreOpen && more.tip}
        {moreOpen && (
          <Menu anchor={moreButton} drop="up" gap={6} width={248} label="More" onClose={() => setMoreOpen(false)}>
            {MORE_MENU.map(entry => (
              <Fragment key={entry.id}>
                {entry.ruled && <MenuRule />}
                <MenuItem
                  icon={<entry.icon className="w-[15px] h-[15px] shrink-0 text-text-secondary" />}
                  onPointerEnter={() => hoverStart(entry.route)}
                  onPointerLeave={hoverEnd}
                  onClick={() => {
                    setMoreOpen(false);
                    if (entry.id === 'projects') router.push(entry.route);
                    else onOpenPage(entry.id);
                  }}
                  trailing={entry.id === 'vault' && vaultUnreadCount > 0
                    ? <span className="font-mono text-[11.5px] text-accent-ink">{vaultUnreadCount}</span>
                    : entry.id === 'whats-new' && whatsNewHasNew && <span aria-hidden className="w-1.5 h-1.5 bg-primary shrink-0" />}
                >
                  {entry.label}
                </MenuItem>
              </Fragment>
            ))}
          </Menu>
        )}
        <span className="flex-1" />
        <IconButton name="Settings" icon={Settings} className={footClass(false)} onClick={() => onOpenPage('settings')} onPointerEnter={() => hoverStart('/settings')} onPointerLeave={hoverEnd} />
      </nav>
    </aside>
  );
}
