import * as fs from 'fs';
import * as path from 'path';
import { noteFolder } from '../core/agent-folder';
import { samePath } from '../platform/path-compare';
import type { AgentStatus } from '../types';

/**
 * Which of Tars's projects have no folder on the disk any more, asked of the disk while Tars is open: the user moves one
 * at any moment, and a project may have no agent to notice. Only whether each folder is there is asked: nothing in it is
 * read. An agent's own record follows (core/agent-folder.ts). Its failures are listed in project-folders.test.ts.
 */

export type FolderAgent = Pick<AgentStatus, 'projectPath' | 'worktreePath' | 'pathMissing' | 'projectMissingSince'>;

export interface MissingProject {
  path: string;
  /** The user added it, so it can be removed. */
  added: boolean;
}

export interface ProjectFoldersDeps {
  added(): string[];
  agents(): FolderAgent[];
  /** The projects the chats are with. */
  chats(): string[];
  /** Some agent's record says another thing of its folder: to be saved. */
  agentsChanged(): void;
  /** What a window shows of them is no longer so: the projects missing now. */
  changed(missing: MissingProject[]): void;
  isGone?(folder: string): Promise<boolean>;
  now?(): number;
}

export interface ProjectFolders {
  look(): Promise<void>;
  /** The disk is asked first. */
  list(): Promise<MissingProject[]>;
  /** As the last look found them. */
  known(): MissingProject[];
}

/** Often enough to be seen soon, a handful of folders at a time. */
export const LOOK_EVERY_MS = 10_000;

/** Nothing is there. A folder that cannot be read, or a disk that fails, is not one that is gone. */
export async function isGone(folder: string, stat: (p: string) => Promise<unknown> = fs.promises.stat): Promise<boolean> {
  try { await stat(folder); return false; } catch (err) { return ['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? ''); }
}

/** The projects the chats are with, but those the user removed: a removed project keeps its chats, settled. */
export function projectsOfChats(chats: ReadonlyArray<{ projectPath: string }>, removed: string[]): string[] {
  return [...new Set(chats.map(c => c.projectPath))].filter(p => !!p && !removed.some(r => samePath(p, r)));
}

export function createProjectFolders(deps: ProjectFoldersDeps): ProjectFolders {
  let missing: MissingProject[] = [];
  let looking: Promise<void> | null = null;

  const projects = (): MissingProject[] => {
    const added = deps.added();
    const all = new Map<string, MissingProject>();
    for (const [i, p] of [...added, ...deps.agents().map(a => a.projectPath), ...deps.chats()].entries()) {
      if (p && path.isAbsolute(p) && !all.has(path.resolve(p))) all.set(path.resolve(p), { path: p.replace(/[\\/]+$/, '') || p, added: i < added.length });
    }
    return [...all.values()];
  };

  const once = async () => {
    const asked = new Map<string, boolean>();
    const folders = new Set([...projects().map(p => p.path), ...deps.agents().flatMap(a => a.worktreePath || [])].map(p => path.resolve(p)));
    await Promise.all([...folders].map(async folder => { asked.set(folder, await (deps.isGone ?? isGone)(folder)); }));

    // Read again: one may have been moved, added or removed while the disk answered. What was not asked is left as it was.
    const gone = (p: string) => asked.get(path.resolve(p));
    let agentsMoved = false;
    for (const agent of deps.agents()) {
      if ([agent.projectPath, agent.worktreePath || agent.projectPath].some(p => !p || gone(p) === undefined)) continue;
      const before = [!!agent.pathMissing, agent.projectMissingSince];
      noteFolder(agent, (deps.now ?? Date.now)(), p => !gone(p));
      if (!!agent.pathMissing !== before[0] || agent.projectMissingSince !== before[1]) agentsMoved = true;
    }
    const next = projects().filter(p => gone(p.path));
    const other = JSON.stringify(next) !== JSON.stringify(missing);
    missing = next;
    if (agentsMoved) deps.agentsChanged();
    if (agentsMoved || other) deps.changed(next);
  };
  const look = () => (looking ??= once().finally(() => { looking = null; }));

  return { look, list: async () => { await look(); return missing; }, known: () => missing };
}
