import * as fs from 'fs';
import * as path from 'path';
import { writeAtomicSync } from '../utils/secret-file';

/**
 * The projects the user took off Tars and has not added again. A folder Claude Code has worked in comes back by itself
 * in the list of projects (fs:list-projects reads ~/.claude/projects): out of Tars's own list was not enough.
 *
 * One is no longer removed once it is added again (`forget`, which every write of the list calls), or once it has an
 * agent it did not have when it was removed, however that agent was made: the agents a removal only stopped stay
 * there, and do not bring it back.
 */

export interface RemovedProjects {
  list(): string[];
  has(folder: string): boolean;
  add(folder: string, agentIds: string[]): void;
  forget(folders: Iterable<string>): void;
  /** The fleet changed: a project with a new agent is back. */
  refresh(): void;
  /** The file was changed under it (core/project-move): read again. */
  reload(): void;
}

interface Entry { path: string; removedAt: string; agents: string[] }

/** The same folder, a last slash aside. */
export const sameFolder = (a: string, b: string): boolean => path.resolve(a) === path.resolve(b);

function read(file: string): Entry[] {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((e: Partial<Entry> | null): Entry[] => (e && typeof e.path === 'string' && path.isAbsolute(e.path)
      ? [{ path: e.path, removedAt: typeof e.removedAt === 'string' ? e.removedAt : '', agents: Array.isArray(e.agents) ? e.agents.filter(a => typeof a === 'string') : [] }]
      : []));
  } catch { return []; }
}

export function createRemovedProjects(deps: {
  file: string;
  agents(): Iterable<{ id: string; projectPath: string }>;
  /** After each change: the whole list. */
  changed(removed: string[]): void;
}): RemovedProjects {
  let entries: Entry[] | null = null;
  const known = () => (entries ??= read(deps.file));

  const keep = (next: Entry[]) => {
    fs.mkdirSync(path.dirname(deps.file), { recursive: true });
    writeAtomicSync(deps.file, JSON.stringify(next, null, 2));
    entries = next;
    deps.changed(next.map(e => e.path));
  };
  /** Only a removal must be on the disk to be said: one that is back is back, written or not. */
  const drop = (gone: (e: Entry) => boolean) => {
    const next = known().filter(e => !gone(e));
    if (next.length === known().length) return;
    try { keep(next); } catch (err) {
      console.warn('[projects] the list of removed projects could not be written:', err instanceof Error ? err.message : err);
      entries = next;
      deps.changed(next.map(e => e.path));
    }
  };
  const refresh = () => {
    if (!known().length) return;
    const agents = [...deps.agents()].filter(a => !!a.projectPath);
    drop(e => agents.some(a => sameFolder(a.projectPath, e.path) && !e.agents.includes(a.id)));
  };

  return {
    list: () => { refresh(); return known().map(e => e.path); },
    has: folder => { refresh(); return known().some(e => sameFolder(e.path, folder)); },
    add: (folder, agentIds) => keep([...known().filter(e => !sameFolder(e.path, folder)), { path: folder, removedAt: new Date().toISOString(), agents: agentIds }]),
    forget: folders => { const back = [...folders]; drop(e => back.some(f => sameFolder(f, e.path))); },
    refresh,
    reload: () => { entries = null; deps.changed(known().map(e => e.path)); },
  };
}
