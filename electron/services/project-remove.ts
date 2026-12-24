import * as path from 'path';
import { hasOrchestratorPowers } from '../core/agent-role';
import { sameFolder, type RemovedProjects } from './removed-projects';

/**
 * A project taken off Tars from the window (projects:remove): its chats settled, its agents deleted or stopped as the
 * user chose, and last its folder out of the list, so a removal that could not finish shows, and is finished by asking
 * again. Nothing in the project's folder is touched, but for the agents' worktrees, which go as Delete takes them
 * (core/agent-remove.ts). project-remove.test.ts says each way this goes wrong.
 */

export interface ProjectAgent { id: string; name?: string; projectPath: string; status: string; role?: string; kind?: string }

export interface ProjectRemovalDeps {
  /** The folders the user added, and how the list is written. */
  projects(): string[];
  writeProjects(list: string[]): void;
  agents(): ProjectAgent[];
  /** `problem`: why no chat can be changed now, or null. */
  chats(): { problem: string | null; chats: Array<{ id: string; projectPath: string; settledAt: string | null }> };
  /** Why it could not be, or null. */
  settle(chatId: string, settled: boolean): string | null;
  /** Whether this build may delete agents with their project: not while a removal can lose a commit (BAC-1172). */
  mayDelete(): boolean;
  deleteAgent(id: string): Promise<{ savedTo?: string; worktreeKept?: string }>;
  stopAgent(id: string): Promise<void>;
  removed: RemovedProjects;
  /** Tars's projects whose folder is not on the disk any more: removed too, though nobody added them. */
  missing(): string[];
  /** No longer the default project, nor a hidden one. */
  forgetSettings(folder: string): void;
}

export interface ProjectRemoved {
  success: true;
  path: string;
  agents: number;
  chats: number;
  kept: Array<{ name: string; savedTo?: string; worktreeKept?: string }>;
}
export interface ProjectNotRemoved {
  success: false;
  code: 'invalid' | 'not-added' | 'chats-unavailable' | 'busy' | 'partial';
  error: string;
  left?: string[];
}

/** How often the fleet is looked at again for an agent made meanwhile. */
const PASSES = 3;

const reasonOf = (err: unknown) => (err instanceof Error ? err.message : String(err));
const no = (code: ProjectNotRemoved['code'], error: string, left?: string[]): ProjectNotRemoved => ({ success: false, code, error, ...(left ? { left } : {}) });

export function createProjectRemoval(deps: ProjectRemovalDeps): { remove(params: unknown): Promise<ProjectRemoved | ProjectNotRemoved> } {
  const running = new Set<string>();

  const run = async (folder: string, mode: 'remove' | 'stop'): Promise<ProjectRemoved | ProjectNotRemoved> => {
    const members = () => deps.agents().filter(a => !!a.projectPath && sameFolder(a.projectPath, folder));
    const there = () => members().filter(a => mode === 'remove' || a.status !== 'stopped');
    const nameOf = (a: ProjectAgent) => a.name || a.id;
    if (mode === 'remove' && !deps.mayDelete() && members().length) {
      return no('busy', 'Tars can\'t remove this project yet: its agents may hold work that isn\'t saved.');
    }

    // The chats first: they are the one step that can be undone.
    const { problem, chats } = deps.chats();
    if (problem) return no('chats-unavailable', `Its chats cannot be settled now, so nothing was removed: ${problem}`);
    const settled: string[] = [];
    for (const chat of chats.filter(c => !c.settledAt && sameFolder(c.projectPath, folder))) {
      const why = deps.settle(chat.id, true);
      if (why) {
        for (const id of settled) deps.settle(id, false);
        return no('chats-unavailable', `Its chats could not be settled, so nothing was removed: ${why}`);
      }
      settled.push(chat.id);
    }

    // Who hands out work goes first, so nobody is given any, nor made, while the others go.
    const rank = (a: ProjectAgent) => (hasOrchestratorPowers(a) ? 0 : 1);
    const gone = new Set<string>();
    const failed = new Set<string>();
    const kept: ProjectRemoved['kept'] = [];
    for (let pass = 0; pass < PASSES; pass++) {
      const todo = there().filter(a => !failed.has(a.id) && !(mode === 'stop' && gone.has(a.id))).sort((a, b) => rank(a) - rank(b));
      if (!todo.length) break;
      for (const agent of todo) {
        const { id } = agent;
        const name = nameOf(agent);
        try {
          if (mode === 'stop') await deps.stopAgent(id);
          else {
            const { savedTo, worktreeKept } = await deps.deleteAgent(id);
            if (savedTo || worktreeKept) kept.push({ name, ...(savedTo ? { savedTo } : {}), ...(worktreeKept ? { worktreeKept } : {}) });
          }
          gone.add(id);
        } catch (err) {
          console.warn(`[projects] ${name} could not be ${mode === 'stop' ? 'stopped' : 'deleted'}: ${reasonOf(err)}`);
          // Out of the fleet before it failed: it is not there to be asked again, and what was not finished is said.
          if (mode === 'remove' && !deps.agents().some(a => a.id === id)) {
            gone.add(id);
            kept.push({ name, worktreeKept: `its removal did not finish (${reasonOf(err)}), so its worktree may still be there` });
          } else failed.add(id);
        }
      }
    }
    const left = there().map(nameOf);
    if (left.length) {
      return no('partial', `${left.join(', ')} could not be ${mode === 'stop' ? 'stopped' : 'deleted'}, so the project stays in the list. Remove it again to finish.`, left);
    }

    // Among the removed ones before it leaves the list: it never shows as a project of Claude Code's in between.
    try {
      deps.removed.add(folder, members().map(a => a.id));
      deps.writeProjects(deps.projects().filter(p => !sameFolder(p, folder)));
    } catch (err) {
      deps.removed.forget([folder]);
      return no('partial', `The list of projects could not be written (${reasonOf(err)}), so the project stays in it. Remove it again to finish.`, []);
    }
    try { deps.forgetSettings(folder); } catch (err) { console.warn(`[projects] the settings still name a removed project: ${reasonOf(err)}`); }
    return { success: true, path: folder, agents: gone.size, chats: settled.length, kept };
  };

  return {
    remove: async params => {
      const p = (params && typeof params === 'object' ? params : {}) as { path?: unknown; agents?: unknown };
      if (typeof p.path !== 'string' || !path.isAbsolute(p.path)) return no('invalid', 'A project is removed by the full path of its folder.');
      if (p.agents !== 'remove' && p.agents !== 'stop') return no('invalid', 'Say whether the project\'s agents are deleted or stopped.');
      const asked = p.path;
      const folder = [...deps.projects(), ...deps.missing()].find(x => sameFolder(x, asked));
      if (!folder) return no('not-added', 'Only a folder you added can be removed.');
      const key = path.resolve(folder);
      if (running.has(key)) return no('busy', 'This project is already being removed.');
      running.add(key);
      try { return await run(folder, p.agents); } finally { running.delete(key); }
    },
  };
}
