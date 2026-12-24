import * as fs from 'fs';
import * as path from 'path';
import { realOf, type MoveRequest, type Moved } from '../core/project-move/move';
import { moverOf } from '../core/project-move/places';
import { isUnder, samePath } from '../platform/path-compare';

/**
 * A project whose folder the user moved, found again from its page (projects:locate): the new folder is looked at, none
 * of the project's agents may run, git is told where the worktrees are now, then everything kept under the path follows
 * (core/project-move), all of it or nothing. The folder is where the user put it: nothing in it is moved or written,
 * but the links git keeps between a repository and its worktrees. project-locate.test.ts says each way this goes wrong.
 */

export interface LocateAgent { id: string; name?: string; projectPath: string; worktreePath?: string; status: string }

export interface ProjectLocateDeps {
  /** The folders the user added. */
  projects(): string[];
  agents(): LocateAgent[];
  /** The folders the chats' conversations ran in. */
  sessionFolders(): string[];
  /** Its CLI holds a terminal, or is starting. */
  running(agent: LocateAgent): boolean;
  /** Why a folder cannot be a project, or null. */
  notAProject(folder: string): string | null;
  /** Why nothing can be moved now, or null: the agents or the chats are not read. */
  problem(): string | null;
  /** `git worktree repair` in the project's folder, for the worktrees that moved with it. */
  repair(folder: string, worktrees: string[]): Promise<void>;
  /** Why the move would be refused, or null: everything is looked at, nothing changed. */
  check(request: MoveRequest, folders: string[], projects: string[]): string | null;
  move(request: MoveRequest, folders: string[], projects: string[]): Moved;
}

export interface ProjectLocated { success: true; path: string }
export interface ProjectNotLocated {
  success: false;
  /** `failed`: a step failed and all is back as it was; `stuck`: some of it is not, and the next start tries again. */
  code: 'invalid' | 'refused' | 'busy' | 'failed' | 'stuck';
  /** One sentence or two, for the page to say after "Not moved: ". */
  error: string;
}

const reasonOf = (err: unknown) => (err instanceof Error ? err.message : String(err)).trim().split('\n')[0].replace(/[.\s]+$/, '');
/** Why git failed, in its words: its error comes after the worktrees it did find. */
const gitReason = (err: unknown) => {
  const lines = String((err as { stderr?: unknown })?.stderr ?? '').split('\n').map(l => l.trim()).filter(Boolean);
  return reasonOf(lines.find(l => /^(fatal|error):/.test(l)) ?? lines[0] ?? err);
};
/** Both ways the project's folder may be named: as Tars has it, and as the system does when a link led to it. */
const moverFor = (from: string, to: string) => moverOf({ from, to, realFrom: realOf(from), realTo: realOf(to) });
const isFile = (p: string) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
const isFolder = (p: string) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
/** Gone for sure, or a link to what is: what cannot be looked at (a disk that is not answering) counts as there. */
const isGone = (p: string) => { try { fs.statSync(p); return false; } catch (err) { return ['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? ''); } };
const namesIn = (dir: string) => { try { return fs.readdirSync(dir); } catch { return []; } };

/** `Ana is still running. Stop it first.` */
function stillRunning(names: string[]): string {
  if (names.length === 1) return `${names[0]} is still running. Stop it first.`;
  return `${names[0]} and ${names.length === 2 ? names[1] : `${names.length - 1} more`} are still running. Stop them first.`;
}

export function createProjectLocate(deps: ProjectLocateDeps): { locate(params: unknown): Promise<ProjectLocated | ProjectNotLocated> } {
  let busy = false;
  const no = (code: ProjectNotLocated['code'], error: string): ProjectNotLocated => ({ success: false, code, error });

  /** Why the project cannot be moved now, or null. Asked before git works, and again right before the move. */
  const refusal = (from: string, to: string): string | null => {
    const problem = deps.problem();
    if (problem) return problem;
    const agents = deps.agents().filter(a => !!a.projectPath);
    const known = [...new Set([...deps.projects(), ...agents.map(a => a.projectPath)])];
    if (!known.some(p => samePath(p, from))) return `${from} is not a project of Tars.`;
    if (!isGone(from)) return `${from} is still there.`;
    if (!isFolder(to)) return `${to} is not a folder.`;
    const why = deps.notAProject(to);
    if (why) return `${to} cannot be a project: ${why}.`;
    const m = moverFor(from, to);
    for (const other of known.filter(p => m.at(p) === p)) {
      if (samePath(other, to)) return `${to} is already a project of Tars.`;
      if (isUnder(other, to)) return `${to} holds another project, ${other}.`;
      if (isUnder(to, other)) return `${to} is inside another project, ${other}.`;
    }
    const twin = known.find((p, i) => m.at(realOf(p)) !== realOf(p) && known.slice(0, i).some(q => !samePath(p, q) && samePath(realOf(p), realOf(q))));
    if (twin) return `Tars has it twice, as ${known.find(q => samePath(realOf(q), realOf(twin)))} and ${twin}. Remove one of the two first.`;
    const its = (p: string | undefined) => !!p && m.at(p) !== p;
    const running = agents.filter(a => (its(a.projectPath) || its(a.worktreePath)) && deps.running(a));
    return running.length ? stillRunning(running.map(a => a.name || a.id)) : null;
  };

  /** The worktrees git keeps for this repository in the project's folder, where they are now, told of it or not: those still one. */
  const worktreesOf = (from: string, to: string): string[] => {
    const m = moverFor(from, to);
    const back = moverFor(to, from);
    const kept = path.join(to, '.git', 'worktrees');
    return namesIn(kept).flatMap(name => {
      let link: string;
      try { link = fs.readFileSync(path.join(kept, name, 'gitdir'), 'utf8').trim(); } catch { return []; }
      const folder = path.dirname(path.resolve(path.join(kept, name), link));
      const now = m.at(folder);
      return (now !== folder || back.at(folder) !== folder) && isFile(path.join(now, '.git')) ? [now] : [];
    });
  };

  const run = async (from: string, to: string): Promise<ProjectLocated | ProjectNotLocated> => {
    const refused = refusal(from, to);
    if (refused) return no('refused', refused);

    const worktrees = worktreesOf(from, to);
    const back = moverFor(to, from);
    const m = moverFor(from, to);
    /** The project's folders a CLI may have worked in, and every project: read again right before the move. */
    const places = (): [folders: string[], projects: string[]] => {
      const found = [path.join(to, '.worktrees'), path.join(to, '.claude', 'worktrees')].flatMap(dir => namesIn(dir).map(n => path.join(dir, n)));
      const agents = deps.agents();
      const folders = [...new Set([
        ...[...worktrees, ...found].map(p => back.at(p)),
        ...agents.map(a => a.worktreePath ?? ''), ...deps.sessionFolders(),
      ])].filter(p => !!p && !samePath(p, from) && m.at(p) !== p);
      return [folders, [...new Set([...deps.projects(), ...agents.map(a => a.projectPath)])].filter(p => !!p)];
    };
    const would = deps.check({ from, to }, ...places());
    if (would) return no('refused', would);

    // Its worktrees, wherever they are, look for it where it was. One that is itself a worktree has a file there: its
    // repository is told where it went.
    if (namesIn(path.join(to, '.git', 'worktrees')).length || isFile(path.join(to, '.git'))) {
      try { await deps.repair(to, worktrees); } catch (err) {
        return no('refused', `git could not find its worktrees again: ${gitReason(err)}.`);
      }
    }
    // An agent may have started meanwhile. From here to the end of the move, nothing else of Tars's runs.
    const since = refusal(from, to);
    if (since) return no('refused', since);
    const moved = deps.move({ from, to }, ...places());
    return moved.ok ? { success: true, path: to } : no(moved.code, moved.error);
  };

  return {
    async locate(params) {
      const { path: from, to } = (params && typeof params === 'object' ? params : {}) as { path?: unknown; to?: unknown };
      if (typeof from !== 'string' || typeof to !== 'string' || !path.isAbsolute(from) || !path.isAbsolute(to)) return no('invalid', 'the folder was not understood.');
      if (busy) return no('busy', 'another project is being moved. Try again in a moment.');
      busy = true;
      try { return await run(path.resolve(from), path.resolve(to)); } finally { busy = false; }
    },
  };
}
