'use client';

import dynamic from 'next/dynamic';
import type { ComponentType } from 'react';
import { Archive, BarChart2, Bot, Brain, CalendarClock, FileDiff, Folder, Gauge, Gift, House, LayoutGrid, Puzzle, ScrollText, Settings, SquareKanban, Waypoints } from 'lucide-react';
import { LoadingPanel } from '@/components/ui';
import type { ShellPlace } from '@/lib/new-shell';

const loading = () => <LoadingPanel what="Opening the page" />;

export type MorePageId = 'review' | 'logs' | 'vault' | 'extensions' | 'usage' | 'traces' | 'resources' | 'brain' | 'settings' | 'whats-new';

export interface MorePage {
  id: MorePageId;
  label: string;
  icon: ComponentType<{ className?: string }>;
  /** The page itself, the one its own route shows, loaded when its card first opens. */
  Page: ComponentType;
  /** What the card's head carries beside esc (the Load window's Window | Projects switch). */
  HeadExtra?: ComponentType;
  /** The page lays out the card's body itself, its own scrolling and its own foot (the Load window's Approve). */
  bare?: boolean;
}

/**
 * The pages that open as a card above the app: More's, and Settings, which has its own icon in the sidebar. The Load
 * window is not one of them: 2.1.0 has no such page (the owner, 01/12), and nothing in the window leads to
 * `components/LoadWindow`.
 */
export const MORE_PAGES: MorePage[] = [
  { id: 'review', label: 'Review', icon: FileDiff, Page: dynamic(() => import('@/app/review/page'), { ssr: false, loading }) },
  { id: 'logs', label: 'Logs', icon: ScrollText, Page: dynamic(() => import('@/app/logs/page'), { ssr: false, loading }) },
  { id: 'vault', label: 'Vault', icon: Archive, Page: dynamic(() => import('@/app/vault/page'), { ssr: false, loading }) },
  { id: 'extensions', label: 'Extensions', icon: Puzzle, Page: dynamic(() => import('@/app/skills/page'), { ssr: false, loading }) },
  { id: 'usage', label: 'Usage', icon: BarChart2, Page: dynamic(() => import('@/app/usage/page'), { ssr: false, loading }) },
  { id: 'traces', label: 'Traces', icon: Waypoints, Page: dynamic(() => import('@/app/traces/page'), { ssr: false, loading }) },
  { id: 'resources', label: 'Resources', icon: Gauge, Page: dynamic(() => import('@/app/resources/page'), { ssr: false, loading }) },
  { id: 'brain', label: 'Brain', icon: Brain, Page: dynamic(() => import('@/app/memory/page'), { ssr: false, loading }) },
  { id: 'settings', label: 'Settings', icon: Settings, Page: dynamic(() => import('@/app/settings/page'), { ssr: false, loading }) },
  { id: 'whats-new', label: "What's New", icon: Gift, Page: dynamic(() => import('@/app/whats-new/page'), { ssr: false, loading }) },
];

/** The pages of the row at the sidebar's foot. */
export const FOOT_PAGES: Array<{ place: ShellPlace; href: string; label: string; icon: ComponentType<{ className?: string }> }> = [
  { place: 'home', href: '/home', label: 'Home', icon: House },
  { place: 'dashboard', href: '/', label: 'Workspace', icon: LayoutGrid },
  { place: 'kanban', href: '/kanban', label: 'Kanban', icon: SquareKanban },
  { place: 'schedules', href: '/crons', label: 'Schedules', icon: CalendarClock },
];

/**
 * Cmd and a digit (Ctrl on Windows, pageShortcutDigit), the digits the classic sidebar gave each page: a page of
 * the main menu is navigated to, a page of More opens as its card above the page, which does not move. Home has none:
 * the ten are taken.
 */
export const PAGE_KEYS: Record<string, { href: string } | { card: MorePageId }> = {
  '1': { href: '/' },
  '2': { href: '/agents' },
  '3': { href: '/kanban' },
  '4': { href: '/crons' },
  '5': { card: 'review' },
  '6': { card: 'logs' },
  '7': { card: 'vault' },
  '8': { href: '/projects' },
  '9': { card: 'extensions' },
  '0': { card: 'usage' },
};

export interface MoreEntry {
  /** A page's card, or a page of its own: Projects, Agents. */
  id: Exclude<MorePageId, 'settings'> | 'projects' | 'agents';
  label: string;
  icon: MorePage['icon'];
  /** The route that shows the same page: where a page of its own goes, and what a rest of the pointer starts reading. */
  route: string;
  /** A page of its own, navigated to: never a card. */
  own?: boolean;
  /** Starts a group, after a rule. */
  ruled?: boolean;
}

const ROUTES: Record<Exclude<MorePageId, 'settings'>, string> = {
  review: '/review', logs: '/logs', vault: '/vault', extensions: '/skills', usage: '/usage',
  traces: '/traces', resources: '/resources', brain: '/memory', 'whats-new': '/whats-new',
};

/**
 * More, in the order of 4.08 of design/b/shell-home.pen. Three rows of the frame come with what they open: Inbox after
 * Projects, Lessons after Brain, Customize the sidebar last. e2e/sidebar-structure.spec.ts keeps their places.
 */
export const MORE_MENU: MoreEntry[] = [
  { id: 'projects', label: 'Projects', icon: Folder, route: '/projects', own: true },
  { id: 'agents', label: 'Agents', icon: Bot, route: '/agents', own: true },
  ...MORE_PAGES.flatMap(({ id, label, icon }) => (id === 'settings' ? [] : [{ id, label, icon, route: ROUTES[id], ruled: id === 'whats-new' }])),
];
