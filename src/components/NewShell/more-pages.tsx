'use client';

import dynamic from 'next/dynamic';
import type { ComponentType } from 'react';
import { Archive, BarChart2, Bot, Brain, FileDiff, Folder, Gauge, Gift, Puzzle, ScrollText, Settings, Waypoints } from 'lucide-react';
import { LoadingPanel } from '@/components/ui';

const loading = () => <LoadingPanel what="Opening the page" />;

export type MorePageId = 'agents' | 'review' | 'logs' | 'vault' | 'extensions' | 'usage' | 'traces' | 'resources' | 'brain' | 'settings' | 'whats-new';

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
  { id: 'agents', label: 'Agents', icon: Bot, Page: dynamic(() => import('@/app/agents/page'), { ssr: false, loading }) },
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

export interface MoreEntry {
  /** A page's card, or Projects, a page of its own. */
  id: Exclude<MorePageId, 'settings'> | 'projects';
  label: string;
  icon: MorePage['icon'];
  /** The route that shows the same page: where Projects goes, and what a rest of the pointer starts reading. */
  route: string;
  /** Starts a group, after a rule. */
  ruled?: boolean;
}

const ROUTES: Record<Exclude<MorePageId, 'settings'>, string> = {
  agents: '/agents', review: '/review', logs: '/logs', vault: '/vault', extensions: '/skills', usage: '/usage',
  traces: '/traces', resources: '/resources', brain: '/memory', 'whats-new': '/whats-new',
};

/**
 * More, in the order of 4.08 of design/b/shell-home.pen. Three rows of the frame come with what they open: Inbox after
 * Projects, Lessons after Brain, Customize the sidebar last. e2e/sidebar-structure.spec.ts keeps their places.
 */
export const MORE_MENU: MoreEntry[] = [
  { id: 'projects', label: 'Projects', icon: Folder, route: '/projects' },
  ...MORE_PAGES.flatMap(({ id, label, icon }) => (id === 'settings' ? [] : [{ id, label, icon, route: ROUTES[id], ruled: id === 'whats-new' }])),
];
