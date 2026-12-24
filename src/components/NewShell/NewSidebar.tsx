'use client';

import { Fragment, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import type { ComponentType, HTMLAttributes } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Ellipsis, FolderPlus, Search, Settings, SquarePen, X } from 'lucide-react';
import { Brand } from '@/components/Brand';
import { Menu, MenuItem, MenuRule, useDisabledReason, useNameTip, type DisabledReason } from '@/components/ui';
import { useWhatsNewBadge } from '@/hooks/useWhatsNewBadge';
import { useAppPathname } from '@/hooks/useAppPathname';
import { useElectronAgents, useElectronFS } from '@/hooks/useElectron';
import { useMissingProjects } from '@/hooks/useMissingProjects';
import { onSettings, shellPlaceFor, type ShellPlace } from '@/lib/new-shell';
import { rendererPlatform } from '@/lib/terminal-keys';
import { useStore } from '@/store';
import { FOOT_PAGES, MORE_MENU, PAGE_KEYS, type MorePageId } from './more-pages';
import { SidebarList } from './SidebarList';
import { UpdateLine } from './UpdateLine';
import { hoverEnd, hoverStart } from '@/lib/prefetch-on-hover';

type Icon = ComponentType<{ className?: string }>;

const footClass = (current: boolean, open = false) =>
  `relative w-9 h-9 shrink-0 flex items-center justify-center transition-colors ${
    current ? 'bg-accent-dim text-accent-ink' : open ? 'bg-secondary text-foreground' : 'text-text-muted hover:bg-secondary hover:text-foreground'
  }`;
const headClass = 'window-no-drag w-8 h-8 flex items-center justify-center text-text-muted hover:text-foreground transition-colors aria-disabled:opacity-40 aria-disabled:cursor-not-allowed';

const SETTINGS = { href: '/settings', label: 'Settings', icon: Settings };

/** A page's icon, its name and the keys that open it in a tip. */
function PageLink({ page, current, keys, beside, ...hover }: {
  page: { href: string; label: string; icon: Icon };
  current: boolean;
  keys?: string;
  beside: boolean;
  onPointerEnter?: () => void;
  onPointerLeave?: () => void;
}) {
  const { control, tip } = useNameTip<HTMLAnchorElement, HTMLAttributes<HTMLAnchorElement>>(hover, page.label, keys, beside);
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
function IconButton({ name, keys, icon: Glyph, className, beside, disabledReason, onClick, ...hover }: {
  name: string;
  keys?: string;
  icon: Icon;
  className: string;
  /** Its tip at its right, on the folded sidebar. */
  beside: boolean;
  disabledReason?: DisabledReason;
  onClick: () => void;
  onPointerEnter?: () => void;
  onPointerLeave?: () => void;
}) {
  const props = { ...hover, onClick };
  const named = useNameTip<HTMLButtonElement, HTMLAttributes<HTMLButtonElement>>(props, name, keys, beside);
  const greyed = useDisabledReason<HTMLButtonElement, HTMLAttributes<HTMLButtonElement>>({ ...props, 'aria-label': name }, disabledReason, beside);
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
function List({ place, ...rest }: { place: ShellPlace | null } & Pick<Parameters<typeof SidebarList>[0], 'folded' | 'agents' | 'added' | 'query'>) {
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
 * chats and agents by project, and the pages as icons at its foot, More and Settings with them. Folded (4.92), it is 72
 * wide: icons, and a square for each chat and agent.
 */
export default function NewSidebar({ onOpenPage, folded, onUnfold, onSearch, drawer, onLeave }: {
  onOpenPage: (id: MorePageId) => void;
  folded: boolean;
  onUnfold: () => void;
  /** Opens the search window, the folded sidebar's only search. */
  onSearch: () => void;
  /** Under 900 wide it is a drawer (4.60, 4.61): whether it is open, and what puts it away. */
  drawer: boolean;
  onLeave: () => void;
}) {
  const pathname = useAppPathname();
  const place = shellPlaceFor(pathname);
  const whatsNewHasNew = useWhatsNewBadge();
  const vaultUnreadCount = useStore(s => s.vaultUnreadCount);
  const [moreOpen, setMoreOpen] = useState(false);
  const moreButton = useRef<HTMLButtonElement>(null);
  const [query, setQuery] = useState('');
  const router = useRouter();
  const { agents } = useElectronAgents();
  const { projects, openFolderDialog, refresh } = useElectronFS();
  const missing = useMissingProjects();
  // One whose folder is missing stays, for its page to find it again.
  const added = useMemo(() => [...new Set([...projects.filter(project => project.custom), ...(missing ?? []).filter(one => one.added)].map(project => project.path))], [projects, missing]);
  // A chat is with a project's orchestrator: with none in any project, New chat has nothing to make.
  const canMakeChat = agents.some(agent => agent.role === 'orchestrator' && !!agent.projectPath);
  const [platform, setPlatform] = useState('');
  useEffect(() => setPlatform(rendererPlatform()), []);

  const goTo = (href: string) => { onLeave(); router.push(href); };
  const addProject = async () => {
    try {
      const picked = await openFolderDialog();
      if (!picked) return;
      const path = picked.replace(/[\\/]+$/, '') || picked;
      await window.electronAPI?.fs?.addCustomProject(path);
      await refresh();
      goTo(`/project?path=${encodeURIComponent(path)}`);
    } catch (error) {
      console.error('Failed to add a project:', error);
    }
  };

  const more = useNameTip<HTMLButtonElement, HTMLAttributes<HTMLButtonElement>>({ onClick: () => setMoreOpen(open => !open) }, 'More', undefined, folded);

  const aside = useRef<HTMLElement>(null);
  useEffect(() => { if (drawer) aside.current?.focus(); }, [drawer]);

  return (
    <aside
      ref={aside}
      id="sidebar"
      aria-label="Sidebar"
      tabIndex={-1}
      // A link leaves it even when it leads to the page shown, whose address moves by its query alone.
      onClick={e => { if (drawer && (e.target as Element).closest('a')) onLeave(); }}
      className={`fixed left-0 top-0 h-screen px-3 pt-6 bg-background flex flex-col z-50 outline-none ${folded ? 'w-[72px]' : 'w-[264px] gap-4'} ${
        drawer ? 'max-[899px]:border-r max-[899px]:border-border-accent motion-safe:max-[899px]:animate-[drawer-in_160ms_ease-out]' : 'max-[899px]:hidden'
      }`}
    >
      <div className={`window-drag shrink-0 flex ${folded ? 'flex-col items-center gap-[18px] pt-2 mb-1.5' : 'h-9 pl-3 items-center'}`}>
        <Brand showWordmark={!folded} markClassName="w-[19px] h-[19px]" wordmarkClassName="text-[22px] font-semibold tracking-[-0.02em] text-foreground" gapClassName="gap-3" />
        {!folded && <span className="flex-1" />}
        <span className={`flex items-center ${folded ? 'flex-col' : 'gap-[11px]'}`}>
          <IconButton name="Add a project" icon={FolderPlus} className={headClass} beside={folded} onClick={() => void addProject()} />
          <IconButton
            name="New chat"
            icon={SquarePen}
            className={headClass}
            beside={folded}
            disabledReason={canMakeChat ? undefined : 'A chat is with the orchestrator of a project, and no project has one yet.'}
            onClick={() => goTo('/chats?new=1')}
          />
          {folded && <IconButton name="Search" keys={platform === 'darwin' ? '⌘K' : 'Ctrl K'} icon={Search} className={headClass} beside onClick={onSearch} />}
        </span>
      </div>

      {!folded && <SearchBox value={query} onChange={setQuery} />}

      <Suspense fallback={<div className="flex-1" />}>
        <List folded={folded} place={place} agents={agents} added={added} query={query} />
      </Suspense>

      <UpdateLine folded={folded} onUnfold={onUnfold} />

      {/* Tars Cloud's account goes here, above the pages, once the app has one. */}
      <nav aria-label="Main menu" className={`shrink-0 flex items-center gap-0.5 border-t border-border ${folded ? 'flex-col pt-3 pb-6' : 'h-[60px]'}`}>
        {FOOT_PAGES.map(page => {
          const digit = Object.keys(PAGE_KEYS).find(key => { const to = PAGE_KEYS[key]; return 'href' in to && to.href === page.href; });
          return <PageLink key={page.href} page={page} current={place === page.place} beside={folded} keys={digit && (platform === 'win32' ? `Ctrl ${digit}` : `⌘${digit}`)} />;
        })}
        <button ref={moreButton} type="button" aria-haspopup="menu" aria-expanded={moreOpen} aria-current={place === 'agents' ? 'true' : undefined} className={footClass(place === 'agents', moreOpen)} {...more.control}>
          <Ellipsis aria-hidden className="w-[18px] h-[18px]" />
          {whatsNewHasNew && <span aria-hidden className="absolute top-1 right-1 w-1.5 h-1.5 bg-primary" />}
        </button>
        {!moreOpen && more.tip}
        {moreOpen && (
          <Menu anchor={moreButton} drop="up" gap={6} beside={folded} width={248} label="More" onClose={() => setMoreOpen(false)}>
            {MORE_MENU.map(entry => (
              <Fragment key={entry.id}>
                {entry.ruled && <MenuRule />}
                <MenuItem
                  icon={<entry.icon className="w-[15px] h-[15px] shrink-0 text-text-secondary" />}
                  onPointerEnter={() => hoverStart(entry.route)}
                  onPointerLeave={hoverEnd}
                  onClick={() => {
                    setMoreOpen(false);
                    if (entry.id === 'projects' || entry.id === 'agents') goTo(entry.route);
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
        {!folded && <span className="flex-1" />}
        <PageLink page={SETTINGS} current={onSettings(pathname)} beside={folded} keys={platform === 'darwin' ? '⌘,' : undefined} onPointerEnter={() => hoverStart('/settings')} onPointerLeave={hoverEnd} />
      </nav>
    </aside>
  );
}
