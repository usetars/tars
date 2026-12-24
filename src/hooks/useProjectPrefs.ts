'use client';

import { useSyncExternalStore } from 'react';
import { agentDeletedNotice, type DeletedNotice } from '@/lib/chat-deleted';
import { pathOf } from '@/lib/project-counts';
import type { ProjectPrefs } from '@/lib/projects-page';

/**
 * What the user decided of their projects, one reading for the whole window, so that the sidebar follows the Projects
 * page at once: those hidden, the default one, and those taken off Tars, which main keeps and announces.
 */

export interface ProjectPrefsState extends ProjectPrefs {
  /** false until the first reading answered. */
  ready: boolean;
  /** What stayed of the agents the last removal deleted, until it is put away. */
  kept: DeletedNotice[];
}

const EMPTY: ProjectPrefsState = { hidden: [], removed: [], defaultPath: '', ready: false, kept: [] };
let state = EMPTY;
const listeners = new Set<() => void>();
let stop: (() => void) | undefined;

function change(patch: Partial<ProjectPrefsState>): void {
  state = { ...state, ...patch };
  listeners.forEach(listener => listener());
}

async function read(): Promise<void> {
  const failed = (what: string) => (error: unknown) => { console.error(`projects: ${what} were not read`, error); return undefined; };
  const [settings, removed] = await Promise.all([
    window.electronAPI?.appSettings?.get().catch(failed('the settings')),
    window.electronAPI?.projects?.removed().catch(failed('the removed ones')),
  ]);
  change({
    ready: true,
    ...(settings && { hidden: settings.hiddenProjects ?? [], defaultPath: settings.defaultProjectPath ?? '' }),
    ...(Array.isArray(removed) && { removed }),
  });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    const stops = [
      window.electronAPI?.projects?.onRemovedChanged(removed => change({ removed })),
      // The default project and the hidden ones name the folder a project is in now.
      window.electronAPI?.projects?.onMoved?.(() => { void read(); }),
    ];
    stop = () => { for (const off of stops) off?.(); };
    void read();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) { stop?.(); stop = undefined; }
  };
}

export const useProjectPrefs = (): ProjectPrefsState => useSyncExternalStore(subscribe, () => state, () => EMPTY);

/** Shown at once, and put back when the app did not save it. */
async function save(shown: Partial<ProjectPrefs>, settings: { hiddenProjects?: string[]; defaultProjectPath?: string }): Promise<void> {
  const { hidden, defaultPath } = state;
  change(shown);
  try {
    const answer = await window.electronAPI?.appSettings?.save(settings);
    if (!answer?.success) throw new Error(answer?.error || 'the app did not save it');
  } catch (error) {
    change({ hidden, defaultPath });
    throw error;
  }
}

export function setProjectHidden(path: string, isHidden: boolean): Promise<void> {
  const hidden = [...state.hidden.filter(one => pathOf(one) !== pathOf(path)), ...(isHidden ? [pathOf(path)] : [])];
  return save({ hidden }, { hiddenProjects: hidden });
}

export const setDefaultProject = (path: string): Promise<void> => save({ defaultPath: path }, { defaultProjectPath: path });

/** Takes a project off Tars, its agents with it. Answers why it is still there, or null once it is gone. */
export async function removeProject(path: string): Promise<string | null> {
  const answer = await window.electronAPI?.projects?.remove({ path, agents: 'remove' });
  await read();
  if (!answer) return 'This window cannot remove a project.';
  if (!answer.success) return answer.error;
  change({ kept: answer.kept.flatMap(({ name, ...stayed }) => agentDeletedNotice({ success: true, ...stayed }, name) ?? []) });
  return null;
}

export const putKeptAway = (): void => change({ kept: [] });
