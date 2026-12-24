'use client';

import { useSyncExternalStore } from 'react';

export interface MissingProject { path: string; added: boolean }

/**
 * The projects whose folder is not on the disk any more, as main last found them, one reading for the whole window; null
 * until it has answered. Main looks while Tars is open, and says when one goes or is back.
 */

const none: () => MissingProject[] | null = () => null;
let state: MissingProject[] | null = null;
const listeners = new Set<() => void>();
let stop: (() => void) | undefined;

function show(next: MissingProject[]): void {
  state = next;
  listeners.forEach(listener => listener());
}

/** The disk asked again, now. */
export async function readMissing(): Promise<MissingProject[]> {
  try {
    const list = await window.electronAPI?.projects?.missing?.();
    if (Array.isArray(list)) show(list);
  } catch (error) {
    console.error('projects: the missing folders were not read', error);
  }
  return state ?? [];
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    const stops = [
      window.electronAPI?.projects?.onMissingChanged?.(show),
      // Found somewhere else: there is no project where it was.
      window.electronAPI?.projects?.onMoved?.(({ from }) => { if (state) show(state.filter(one => one.path !== from)); }),
    ];
    stop = () => { for (const off of stops) off?.(); };
    void readMissing();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) { stop?.(); stop = undefined; }
  };
}

export const useMissingProjects = (): MissingProject[] | null => useSyncExternalStore(subscribe, () => state, none);
