'use client';

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { Menu as MenuIcon } from 'lucide-react';
import { useAppPathname } from '@/hooks/useAppPathname';
import { useMachineAlerts } from '@/hooks/useMachineAlerts';
import { bandOf } from '@/lib/machine-alerts';
import NewSidebar from './NewSidebar';
import { PageCard } from './PageCard';
import { MachineBand } from './MachineBand';
import { MORE_PAGES, PAGE_KEYS, type MorePageId } from './more-pages';
import { SearchWindow } from './SearchWindow';
import { NewAgentDialog } from '@/components/NewAgentDialog';
import { DataFolderNotice } from '@/components/DataFolderNotice';
import { EndpointProxyNotice } from '@/components/EndpointProxyNotice';
import { WindowsCaption } from '@/components/WindowsCaption';
import { onSettings, shellPlaceFor } from '@/lib/new-shell';
import type { PaletteOpen } from '@/lib/palette';
import { foldShortcut, pageShortcutDigit, rendererPlatform, searchShortcut } from '@/lib/terminal-keys';
import { ipcReason } from '@/lib/ipc-error';
import { useStore } from '@/store';

const FOLDED_KEY = 'tars-sidebar-folded';

/** Narrower, a window zoomed in, the sidebar is a drawer, whole whether it was folded or not. */
const WIDE = '(min-width: 900px)';
const onWide = (changed: () => void) => {
  const query = window.matchMedia(WIDE);
  query.addEventListener('change', changed);
  return () => query.removeEventListener('change', changed);
};

/** A question or a form open over the page keeps the keys: only a page's card and the search let the shell's through. */
const dialogAsks = () => [...document.querySelectorAll('[role="dialog"]')].some(d => !d.matches('[data-page-card], [data-search]'));

/**
 * The shell, the only one since 3.0.0 (JeanBrasse, 26/11): the sidebar of design/b/shell-home.pen, 264 wide, or folded
 * to 72 by Cmd+B (Ctrl+Shift+S on Windows and Linux; 4.92), the page in the main column with the gutters every page is
 * drawn for (`Shell · <page>`), and a page of More as a card above it (`Shell · <page> card`). Under 900 wide, which is
 * a window zoomed in, the sidebar is a drawer (4.60, 4.61). Going to another page puts the card away. On Windows,
 * WindowsCaption draws the caption band over it (`Shell · Windows caption`).
 */
export default function NewShell({ children }: { children: ReactNode }) {
  const pathname = useAppPathname();
  const router = useRouter();
  const [open, setOpen] = useState<MorePageId | null>(null);
  const close = useCallback(() => setOpen(null), []);
  const [drawer, setDrawer] = useState(false);

  useEffect(() => {
    setOpen(null);
  }, [pathname]);

  // A page of More asked for from a page (`requestMore`); one that More does not list opens nothing, and null puts the
  // card away: a card that goes to another part of the page under it does not move the path.
  const moreRequest = useStore(s => s.moreRequest);
  useEffect(() => {
    const asked = MORE_PAGES.find(p => p.id === moreRequest?.page);
    if (asked) setOpen(asked.id);
    else if (moreRequest?.page === null) setOpen(null);
  }, [moreRequest]);

  useEffect(() => {
    // Windows: Ctrl and a digit from anywhere but a text field, a terminal included (its panels moved to Alt and a
    // digit). See pageShortcutDigit.
    const platform = rendererPlatform();
    const onKey = (e: KeyboardEvent) => {
      const digit = pageShortcutDigit(e, platform, e.target as HTMLElement | null);
      const to = digit === null ? undefined : PAGE_KEYS[digit];
      if (!to) return;
      e.preventDefault();
      setDrawer(false);
      if ('card' in to) setOpen(to.card);
      else { setOpen(null); router.push(to.href); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [router]);

  const [searching, setSearching] = useState(false);
  const [newAgent, setNewAgent] = useState(false);
  const closeSearch = useCallback(() => setSearching(false), []);
  useEffect(() => {
    const platform = rendererPlatform();
    const onKey = (e: KeyboardEvent) => {
      if (!searchShortcut(e, platform, e.target as HTMLElement | null)) return;
      if (dialogAsks()) return;
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) setSearching(was => !was);
    };
    // Before the page and its terminals, which would write the key.
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);
  const wide = useSyncExternalStore(onWide, () => window.matchMedia(WIDE).matches, () => true);
  const [kept, setKept] = useState(false);
  const folded = kept && wide;
  useEffect(() => {
    try { setKept(localStorage.getItem(FOLDED_KEY) === '1'); } catch { /* storage refused: stay open */ }
  }, []);
  const drawerButton = useRef<HTMLButtonElement>(null);
  const leaveDrawer = useCallback(() => setDrawer(false), []);
  const fold = useCallback(() => {
    if (!wide) {
      if (drawer) drawerButton.current?.focus();
      setDrawer(!drawer);
      return;
    }
    try { localStorage.setItem(FOLDED_KEY, kept ? '0' : '1'); } catch { /* not remembered, still folds */ }
    setKept(!kept);
  }, [wide, kept, drawer]);
  useEffect(() => {
    const platform = rendererPlatform();
    // After the page, whose own use of the key comes first (bold, in a document of the Vault).
    const onKey = (e: KeyboardEvent) => {
      if (!foldShortcut(e, platform) || e.defaultPrevented || dialogAsks()) return;
      e.preventDefault();
      if (!e.repeat) fold();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [fold]);
  const openFound = useCallback(async (to: PaletteOpen): Promise<string | null> => {
    if ('reveal' in to) {
      try {
        const answer = await window.electronAPI?.shell?.reveal(to.reveal);
        if (!answer?.success) return `Not shown: ${answer?.error ?? 'the app did not answer'}.`;
      } catch (error) {
        return `Not shown: ${ipcReason(error, 'the call failed')}.`;
      }
    } else if ('act' in to && to.act === 'fold-sidebar') {
      fold();
      setSearching(false);
      return null;
    } else if ('act' in to) { setOpen(null); setNewAgent(true); }
    else if ('card' in to) setOpen(MORE_PAGES.find(p => p.id === to.card)?.id ?? null);
    else { setOpen(null); router.push(to.href); }
    setDrawer(false);
    setSearching(false);
    return null;
  }, [router, fold]);

  useEffect(() => {
    if (!drawer) return;
    const button = drawerButton.current;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      setDrawer(false);
      button?.focus();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [drawer]);
  const openPage = useCallback((id: MorePageId) => { setDrawer(false); setOpen(id); }, []);
  // Home keeps room for the button beside its first line; every other page starts under it.
  const beside = shellPlaceFor(pathname) === 'home';
  // Settings too at 200 %, where its title is on the button's line (15.192 of design/b/settings.pen).
  const besideSmall = onSettings(pathname);

  const machine = useMachineAlerts();
  const banded = bandOf(machine) !== null;

  const page = open ? MORE_PAGES.find(p => p.id === open) : undefined;

  return (
    <>
      {/* The traffic lights' drag strip, the sidebar's width only. */}
      <div className={`window-drag fixed top-0 left-0 h-7 max-[899px]:h-3 z-[60] ${folded ? 'w-[72px]' : 'w-[264px]'}`} />
      <WindowsCaption />
      {drawer && <div aria-hidden className="fixed inset-0 z-[49] bg-scrim min-[900px]:hidden" onMouseDown={leaveDrawer} />}
      <NewSidebar onOpenPage={openPage} folded={folded} onUnfold={fold} onSearch={() => setSearching(true)} drawer={drawer} onLeave={leaveDrawer} />
      <main className={`min-h-screen ${folded ? 'ml-[72px]' : 'ml-[264px]'} max-[899px]:ml-0 px-[26px] pb-[22px] pt-[22px] ${banded ? '[--band:70px]' : ''} ${
        beside ? '' : banded ? 'max-[899px]:[--band:114px]' : 'max-[899px]:[--band:44px]'} ${
        !besideSmall ? '' : banded ? 'max-[692px]:[--band:70px]' : 'max-[692px]:[--band:0px]'}`}>
        <DataFolderNotice className="-mx-[26px] -mt-[22px] mb-[22px]" />
        <EndpointProxyNotice className="-mx-[26px] mb-[22px] first:-mt-[22px]" />
        {banded && machine && <MachineBand view={machine} />}
        <div className={`relative z-10 h-8 w-8 -ml-0.5 min-[900px]:hidden ${beside ? '-mt-1.5 -mb-[26px]' : '-mt-2.5 mb-[22px]'} ${besideSmall ? 'max-[692px]:mt-0 max-[692px]:-mb-8' : ''}`}>
          <button
            ref={drawerButton}
            type="button"
            aria-label="Open the sidebar"
            aria-expanded={drawer}
            aria-controls="sidebar"
            onClick={() => setDrawer(true)}
            className="window-no-drag w-8 h-8 flex items-center justify-center border border-border-accent bg-background text-text-secondary hover:text-foreground hover:bg-secondary transition-colors"
          >
            <MenuIcon aria-hidden className="w-[15px] h-[15px]" />
          </button>
        </div>
        {children}
      </main>
      {page && <PageCard page={page} onClose={close} />}
      {searching && <SearchWindow folded={folded} onOpen={openFound} onClose={closeSearch} />}
      {newAgent && <NewAgentDialog onClose={() => setNewAgent(false)} />}
    </>
  );
}
