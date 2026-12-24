'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useChats } from '@/hooks/useChats';
import { useElectronAgents, useElectronFS } from '@/hooks/useElectron';
import { useLastSessions } from '@/hooks/useLastSessions';
import { useMissingProjects } from '@/hooks/useMissingProjects';
import { useProjectPrefs } from '@/hooks/useProjectPrefs';
import { pathOf } from '@/lib/project-counts';
import { projectLines, type ProjectLine, type ProjectsInput } from '@/lib/projects-page';

const LEGACY = 'dorothy-custom-projects';

/** The folders an older Tars kept in this window's storage, given to main once. Answers whether there were any. */
async function moveOldProjects(): Promise<boolean> {
  try {
    const kept = localStorage.getItem(LEGACY);
    if (!kept) return false;
    for (const project of JSON.parse(kept) as Array<{ path?: string }>) if (project?.path) await window.electronAPI?.fs?.addCustomProject(project.path);
    localStorage.removeItem(LEGACY);
    return true;
  } catch (error) {
    console.error('projects: the old list was not moved', error);
    return false;
  }
}

/** Everything the Projects page and a project's page are drawn from. */
export function useProjects() {
  const fleet = useElectronAgents();
  const { projects, isLoading: foldersLoading, openFolderDialog, refresh: readFolders } = useElectronFS();
  const { chats, at } = useChats();
  const prefs = useProjectPrefs();
  const [opened] = useState(() => Date.now());
  const now = at || opened;
  const { agents } = fleet;

  useEffect(() => { void moveOldProjects().then(moved => { if (moved) void readFolders(); }); }, [readFolders]);

  const { seen, read } = useLastSessions([...projects.map(project => project.path), ...agents.map(agent => agent.projectPath)].filter(Boolean).map(pathOf));
  // The first reading may have found folders another CLI than Claude Code worked in.
  useEffect(() => { if (read) void readFolders(); }, [read, readFolders]);

  const gone = useMissingProjects();
  // Main lists the folders that are there: one that is missing stays in the list.
  const known = useMemo(() => [...projects, ...(gone ?? []).map(({ path, added }) => ({ path, custom: added }))], [projects, gone]);
  const input = useMemo((): ProjectsInput => ({ known, seen, agents, chats: chats ?? [], prefs, now, missing: gone?.map(one => one.path) }), [known, seen, agents, chats, prefs, now, gone]);
  const lines = useMemo(() => projectLines(input), [input]);
  /** One project's line, a folder Tars does not list, or no longer, included: its page can still be opened. */
  const lineOf = useCallback((path: string): ProjectLine => {
    const at = pathOf(path);
    return lines.find(line => line.path === at) ?? projectLines({ ...input, known: [...input.known, { path: at }], prefs: { ...input.prefs, removed: [] } }).find(line => line.path === at)!;
  }, [lines, input]);

  const { readError, refresh: readFleet } = fleet;
  const unread = agents.length === 0 ? readError : null;
  const retry = useCallback(() => Promise.all([readFleet(), readFolders()]), [readFleet, readFolders]);
  const addFolder = useCallback(async (path: string): Promise<void> => {
    const answer = await window.electronAPI?.fs?.addCustomProject(path);
    if (!answer?.success) throw new Error(answer?.error || 'the app did not add it');
    await readFolders();
  }, [readFolders]);
  /** The folder picked, added to Tars; null when none was. */
  const add = useCallback(async (): Promise<string | null> => {
    const picked = await openFolderDialog();
    if (!picked) return null;
    await addFolder(pathOf(picked));
    return pathOf(picked);
  }, [openFolderDialog, addFolder]);

  const loading = foldersLoading || fleet.isLoading || chats === null || !prefs.ready;
  return { lines, lineOf, fleet, chats: input.chats, prefs, now, loading, unread, retry, add, addFolder };
}
