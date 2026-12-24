import * as fs from 'fs';
import * as path from 'path';
import { realOf, type MoveRequest, type Moved } from '../core/project-move/move';
import { moverOf } from '../core/project-move/places';
import { isUnder, samePath } from '../platform/path-compare';
import type { HeldBack } from './agent-sleep';

/**
 * A project whose folder the user moved, found again from its page (projects:locate): the new folder is looked at, none
 * of the project's agents may be working or hold text in its field, git is told where the worktrees are now, those at rest are closed, everything
 * kept under the path follows (core/project-move), all of it or nothing, and they are opened again on their conversations. The folder is where the user put it: nothing in it is moved or written,
 * but the links git keeps between a repository and its worktrees. project-locate.test.ts says each way this goes wrong.
 */

export interface LocateAgent {
  id: string;
  name?: string;
  /** The title of the chat it runs: what the page names it by. */
  chat?: string;
  projectPath: string;
  worktreePath?: string;
  status: string;
}

export interface ProjectLocateDeps {
  /** The folders the user added. */
  projects(): string[];
  agents(): LocateAgent[];
  /** The folders the chats' conversations ran in. */
  sessionFolders(): string[];
  /** Its CLI holds a terminal, or is starting. */
  open(agent: LocateAgent): boolean;
  /** Which of these are not to be closed, by their ids, and why: it would cut something. */
  working(agents: LocateAgent[]): Promise<Array<{ id: string; why: HeldBack }>>;
  /** Its CLI ended, its conversation kept: asleep, until something needs it. */
  close(agent: LocateAgent): Promise<void>;
  /** Started on its conversation, asleep or not. */
  reopen(agent: LocateAgent): Promise<void>;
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
  /** `there`: its folder is where it was; `failed`: a step failed and all is back as it was; `stuck`: some of it is not, and the next start tries again. */
  code: 'invalid' | 'there' | 'refused' | 'busy' | 'failed' | 'stuck';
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

/** `Ana`, `Ana and Ben`, `Ana and 2 more`. */
const who = (agents: LocateAgent[]) => {
  const names = agents.map(a => a.chat || a.name || a.id);
  return names.length === 1 ? names[0] : `${names[0]} and ${names.length === 2 ? names[1] : `${names.length - 1} more`}`;
};
type Held = LocateAgent & { why: HeldBack };
/** What is said of one and of several held back, the surest first, and no more than Tars can read. */
const SAID: ReadonlyArray<[why: HeldBack, one: string, several: string]> = [
  ['works', 'is still working', 'are still working'],
  ['text', 'has text left in its field', 'have text left in their fields'],
  ['unread', 'may still be working', 'may still be working'],
  ['unsure', 'may have text left in its field', 'may have text left in their fields'],
];
const stopFirst = (held: Held[]) => {
  const said = SAID.flatMap(([why, one, several]) => {
    const these = held.filter(a => a.why === why);
    return these.length ? [`${who(these)} ${these.length === 1 ? one : several}.`] : [];
  });
  return `${said.join(' ')} Stop ${held.length === 1 ? 'it' : 'them'} first.`;
};

export interface ProjectLocate {
  locate(params: unknown): Promise<ProjectLocated | ProjectNotLocated>;
  /** The folders were looked at again: one a move failed for may be back where it was. */
  lookedAgain(): void;
}

export function createProjectLocate(deps: ProjectLocateDeps): ProjectLocate {
  let busy = false;
  /** The agents closed for a project whose move then failed, by its folder: opened once it is found, or back. */
  const closedFor = new Map<string, Set<string>>();
  const no = (code: ProjectNotLocated['code'], error: string): ProjectNotLocated => ({ success: false, code, error });

  /** The project's agents that hold a terminal, those of a worktree in it included. */
  const openIn = (from: string, to: string): LocateAgent[] => {
    const m = moverFor(from, to);
    const its = (p: string | undefined) => !!p && m.at(p) !== p;
    return deps.agents().filter(a => (its(a.projectPath) || its(a.worktreePath)) && deps.open(a));
  };
  /** Those open now, and those of them that work. */
  const lookAtThem = async (from: string, to: string): Promise<{ open: LocateAgent[]; working: Held[] }> => {
    const open = openIn(from, to);
    const held = new Map((open.length ? await deps.working(open) : []).map(a => [a.id, a.why]));
    return { open, working: open.flatMap(a => { const why = held.get(a.id); return why ? [{ ...a, why }] : []; }) };
  };

  /** Why the project cannot be moved now, or null, but for its agents. Asked before git works, and again right before the move. */
  const refusal = (from: string, to: string): ProjectNotLocated | null => {
    const problem = deps.problem();
    if (problem) return no('refused', problem);
    const agents = deps.agents().filter(a => !!a.projectPath);
    const known = [...new Set([...deps.projects(), ...agents.map(a => a.projectPath)])];
    if (!known.some(p => samePath(p, from))) return no('refused', `${from} is not a project of Tars.`);
    if (!isGone(from)) return no('there', `${from} is still there.`);
    if (!isFolder(to)) return no('refused', `${to} is not a folder.`);
    const why = deps.notAProject(to);
    if (why) return no('refused', `${to} cannot be a project: ${why}.`);
    const m = moverFor(from, to);
    for (const other of known.filter(p => m.at(p) === p)) {
      if (samePath(other, to)) {
        // Only added, it is this project, found by hand: nothing is lost by its being one.
        if (agents.some(a => samePath(a.projectPath, to))) return no('refused', `${to} is already a project of Tars, with agents. Remove it from Tars, then try again.`);
      } else if (isUnder(other, to)) return no('refused', `${to} holds another project, ${other}.`);
      else if (isUnder(to, other)) return no('refused', `${to} is inside another project, ${other}.`);
    }
    const twin = known.find((p, i) => m.at(realOf(p)) !== realOf(p) && known.slice(0, i).some(q => !samePath(p, q) && samePath(realOf(p), realOf(q))));
    return twin ? no('refused', `Tars has it twice, as ${known.find(q => samePath(realOf(q), realOf(twin)))} and ${twin}. Remove one of the two first.`) : null;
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

  /** One stopped, opened or deleted since is left as it is; one woken while there was no folder could not start. */
  const openAgain = (from: string) => {
    const ids = closedFor.get(from);
    closedFor.delete(from);
    for (const a of ids ? deps.agents().filter(a => ids.has(a.id) && a.status !== 'stopped' && !deps.open(a)) : []) {
      deps.reopen(a).catch(err => console.error(`[project-locate] ${a.name || a.id} stays asleep: ${reasonOf(err)}`));
    }
  };

  const run = async (from: string, to: string): Promise<ProjectLocated | ProjectNotLocated> => {
    const refused = refusal(from, to);
    if (refused) return refused;
    const { working } = await lookAtThem(from, to);
    if (working.length) return no('refused', stopFirst(working));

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
      return [folders, [...new Set([...deps.projects(), ...agents.map(a => a.projectPath)])].filter(p => !!p && !samePath(p, to))];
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
    // Read again: git took its time. Then those at rest are closed, with nothing awaited since they were read.
    const since = refusal(from, to);
    if (since) return since;
    const { open: closed, working: started } = await lookAtThem(from, to);
    if (started.length) return no('refused', stopFirst(started));
    closedFor.set(from, new Set([...closedFor.get(from) ?? [], ...closed.map(a => a.id)]));
    await Promise.all(closed.map(a => deps.close(a).catch(err => console.error(`[project-locate] ${a.name || a.id} could not be closed: ${reasonOf(err)}`))));
    // One may have started while they closed. From here to the end of the move, nothing else of Tars's runs.
    const left = openIn(from, to);
    // Nowhere to open them again but in the new folder.
    const shut = closed.filter(a => !left.some(l => l.id === a.id));
    const asleep = shut.length ? ` ${who(shut)} ${shut.length === 1 ? 'is' : 'are'} asleep until the folder is found.` : '';
    const last = refusal(from, to) ?? (left.length ? no('refused', stopFirst(left.map(a => ({ ...a, why: 'works' })))) : null);
    if (last) return last.code === 'there' ? last : { ...last, error: `${last.error}${asleep}` };
    const moved = deps.move({ from, to }, ...places());
    if (!moved.ok) return no(moved.code, `${moved.error}${asleep}`);
    return { success: true, path: to };
  };

  return {
    async locate(params) {
      const { path: from, to } = (params && typeof params === 'object' ? params : {}) as { path?: unknown; to?: unknown };
      if (typeof from !== 'string' || typeof to !== 'string' || !path.isAbsolute(from) || !path.isAbsolute(to)) return no('invalid', 'the folder was not understood.');
      if (busy) return no('busy', 'another project is being moved. Try again in a moment.');
      busy = true;
      try {
        const answer = await run(path.resolve(from), path.resolve(to));
        if (answer.success || (answer.code === 'there' && isFolder(from))) openAgain(path.resolve(from));
        return answer;
      } finally { busy = false; }
    },
    lookedAgain() {
      // A move under way opens its own.
      if (!busy) for (const from of [...closedFor.keys()].filter(isFolder)) openAgain(from);
    },
  };
}
