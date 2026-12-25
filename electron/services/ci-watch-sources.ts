import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isUnder, samePath } from '../platform/path-compare';
import { safeGit } from '../utils/safe-git';
import { quoted } from '../utils/reveal';
import { githubRepoOf } from './github-watch';

/**
 * What the CI watch (ci-watch.ts) reads on this machine: the repositories of the projects, the agent that wrote a
 * commit, and the files a CI of the user's own writes when a check ends.
 */

export interface CiRepo { repo: string; projects: string[] }

/** How many folders of one project are looked in for a repository. */
const MAX_FOLDERS = 200;

const originOf = async (folder: string): Promise<string | undefined> => {
  try { return githubRepoOf((await safeGit(folder, ['remote', 'get-url', 'origin'])).stdout); } catch { return undefined; }
};

/** The folders directly in this one that have a `.git`, no link followed; none of the user's home or above it. */
function repositoriesIn(project: string): string[] {
  const home = os.homedir();
  if (samePath(project, home) || isUnder(home, project)) return [];
  try {
    return fs.readdirSync(project, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
      .map(entry => path.join(project, entry.name))
      .filter(folder => fs.existsSync(path.join(folder, '.git')))
      .sort()
      .slice(0, MAX_FOLDERS);
  } catch {
    return [];
  }
}

/**
 * The GitHub repositories of these projects, each once with the projects that hold it. A project is often a folder of
 * several repositories and is none itself. A project whose own folder is the repository comes before one that only
 * holds a copy of it: its orchestrator is told first. Only these projects are read: a folder inside one of them that is
 * itself another project of `known` (every project Tars knows) is that project's, and is left to it.
 */
export async function ciRepos(projects: string[], known: string[] = projects): Promise<CiRepo[]> {
  const found = new Map<string, CiRepo>();
  const add = async (folder: string, project: string) => {
    const repo = await originOf(folder);
    if (!repo) return;
    const entry = found.get(repo.toLowerCase()) ?? { repo, projects: [] };
    if (!entry.projects.includes(project)) entry.projects.push(project);
    found.set(repo.toLowerCase(), entry);
  };
  const all = [...new Set(projects)];
  const others = known.filter(p => !all.some(q => samePath(p, q)));
  for (const project of all) await add(project, project);
  for (const project of all) {
    for (const folder of repositoriesIn(project)) if (!others.some(p => samePath(p, folder))) await add(folder, project);
  }
  return [...found.values()];
}

/** An agent and the folder it works in. */
export interface CiAgent { id: string; folder: string; projectPath: string }

/** The lines of a folder's own log of HEAD that say a commit was made there, not fetched, merged forward or checked out. */
const MADE = /^(?:commit\b|cherry-pick\b|revert\b|rebase \((?:pick|reword|edit|squash|fixup|continue)\))/;

/**
 * The agents that wrote this commit: the ones whose folder's log says it was made there; when none does, the ones whose
 * folder is on its branch. Read from git now: the branch on an agent's record is the one it was created with. `repos`
 * is every name the repository goes by (a remote may still hold an old one). More than one is a doubt, the caller's.
 */
export async function ciAuthors<A extends CiAgent>(agents: Iterable<A>, repos: string[], branch: string, commit: string): Promise<A[]> {
  const names = repos.map(r => r.toLowerCase());
  const byFolder = new Map<string, A[]>();
  for (const agent of agents) if (agent.folder) byFolder.set(agent.folder, [...(byFolder.get(agent.folder) ?? []), agent]);
  const made: A[] = [];
  const onBranch: A[] = [];
  for (const [folder, there] of byFolder) {
    const repo = await originOf(folder);
    if (!repo || !names.includes(repo.toLowerCase())) continue;
    try {
      const log = (await safeGit(folder, ['log', '-g', '-n', '200', '--format=%H %gs', 'HEAD'])).stdout;
      if (log.split('\n').some(line => line.startsWith(`${commit} `) && MADE.test(line.slice(commit.length + 1)))) made.push(...there);
    } catch { /* no commit yet */ }
    try {
      if ((await safeGit(folder, ['symbolic-ref', '--short', '-q', 'HEAD'])).stdout.trim() === branch) onBranch.push(...there);
    } catch { /* on no branch */ }
  }
  return made.length ? made : onBranch;
}

/** One check that ended on a CI of the user's own. */
export interface CiRun {
  run: string;
  /** `name` or `owner/name`. */
  repo: string;
  /** null for a run of no pull request, main's included. */
  pr: number | null;
  branch: string;
  commit: string;
  check: string;
  result: 'red' | 'green' | 'not_played';
  expectedRed: boolean;
  throwaway: boolean;
  log: string;
  endedAt: number;
  /** Who started the run, which is not always who wrote the pull request. Its name is not kept: nothing is decided by it. */
  agentId?: string;
}

const RESULT_AGE_MS = 7 * 24 * 3_600_000;
const MAX_RESULTS = 500;
const MAX_RESULT_BYTES = 64 * 1024;
const noted = new Set<string>();

function runOf(text: string): CiRun | undefined {
  let r: Record<string, unknown>;
  try { r = JSON.parse(text) as Record<string, unknown>; } catch { return undefined; }
  if (!r || typeof r !== 'object' || r.v !== 1) return undefined;
  const { run, repo, pr, branch, commit, check, result, log, ended, agent } = r;
  if (typeof run !== 'string' || !run || typeof branch !== 'string' || typeof check !== 'string' || !check) return undefined;
  if (typeof repo !== 'string' || !/^(?:[A-Za-z0-9_.-]+\/)?[A-Za-z0-9_.-]+$/.test(repo)) return undefined;
  if (pr !== null && !(Number.isSafeInteger(pr) && (pr as number) > 0)) return undefined;
  if (typeof commit !== 'string' || !/^[0-9a-f]{40}$/.test(commit)) return undefined;
  if (result !== 'red' && result !== 'green' && result !== 'not_played') return undefined;
  const endedAt = typeof ended === 'string' ? Date.parse(ended) : NaN;
  if (!Number.isFinite(endedAt)) return undefined;
  const agentId = agent && typeof agent === 'object' ? (agent as { id?: unknown }).id : undefined;
  return {
    run, repo, pr: pr as number | null, branch, commit, check, result, endedAt,
    expectedRed: r.expected_red === true, throwaway: r.throwaway === true, log: typeof log === 'string' ? log : '',
    ...(typeof agentId === 'string' && agentId ? { agentId } : {}),
  };
}

/**
 * The results a CI of the user's own left for these repositories, in a folder of `folder` named after each
 * (`<folder>/harbor/` for `acme/harbor`): one JSON file per check that ended, of the last 7 days. The folder of any
 * other repository is not opened. No folder, no result. Nothing is written or removed there: a file that cannot be read
 * is left as it is, named once in Tars's own log, and read again at the next pass, since it may be half written.
 */
export function readCiResults(folder: string | undefined, repos: string[]): CiRun[] {
  if (!folder || !path.isAbsolute(folder)) return [];
  const files: Array<{ file: string; name: string; at: number }> = [];
  for (const repo of new Set(repos.map(r => r.split('/')[1] ?? ''))) {
    if (!/^[A-Za-z0-9_.-]+$/.test(repo) || /^\.+$/.test(repo)) continue;
    let names: string[] = [];
    try { names = fs.readdirSync(path.join(folder, repo)); } catch { /* none written for it */ }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const file = path.join(folder, repo, name);
      try {
        const st = fs.lstatSync(file);
        if (st.isFile() && Date.now() - st.mtimeMs <= RESULT_AGE_MS) files.push({ file, name, at: st.mtimeMs });
      } catch { /* gone since it was listed */ }
    }
  }
  const runs: CiRun[] = [];
  for (const { file, name } of files.sort((a, b) => b.at - a.at).slice(0, MAX_RESULTS)) {
    let run: CiRun | undefined;
    try { run = fs.statSync(file).size <= MAX_RESULT_BYTES ? runOf(fs.readFileSync(file, 'utf-8')) : undefined; } catch { /* said below */ }
    if (run) runs.push(run);
    else if (!noted.has(file)) {
      noted.add(file);
      console.warn(`[ci] ${quoted(name)} is no CI result Tars can read: left where it is`);
    }
  }
  return runs;
}
