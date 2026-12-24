import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { app } from 'electron';
import { END_GRACE_MS, probeVersion } from '../core/version-probe';
import { getPath, withPath } from '../platform';
import { classifyInstall, locate } from './cli-updater';
import { buildFullPath } from '../utils/path-builder';
import { cliPathDirs } from '../utils/cli-path-dirs';
import { readAppSettingsFromDisk } from '../providers/cli-provider';
import { olderThan, versionAtLeast } from '../utils/version';

export { olderThan, versionAtLeast };

/**
 * The state mod: Claude Code reports an agent's state to Tars from inside the
 * CLI (mods/tars-state/, a hooks module of Claude Code's function hooks).
 *
 * JeanBrasse's go of 2026-10-05, step 1 of ETUDE-MODS-CLAUDE-CODE.md. The mod posts
 * what the four shell hooks post (SessionStart's registration,
 * UserPromptSubmit's running, Stop's output and idle, StopFailure's error),
 * marked `via: 'mod'`, and a heartbeat every 15 s from the CLI's own event
 * loop. It reads and reports: it changes nothing in what the agent does.
 *
 * Measured on claude 2.1.289 (mods-study/ in the review folder): a module
 * loaded through CLAUDE_CODE_PLUGIN_DIRS sees `classic.SessionStart`,
 * `classic.UserPromptSubmit` and `classic.Stop` with the shell hooks' own
 * inputs, and the shell hooks still run when it calls `next`. The API is early
 * access: only a claude at that version or newer is handed the mod, and a
 * session that never registers through it keeps today's path, the shell hooks
 * and #283's stall rule, untouched.
 */

/** The first version the mod was measured on. */
export const MOD_MIN_CLAUDE = '2.1.289';

/**
 * The environment a launch adds for the mod: the folder, after any the user
 * named, and the switch. Nothing for another CLI, an older or unknown claude,
 * or a build without the folder.
 */
export function stateModEnv(opts: {
  binaryName: string;
  version: string | null;
  dir: string;
  base: Record<string, string | undefined>;
}): Record<string, string> {
  if (opts.binaryName !== 'claude' || !opts.version || !versionAtLeast(opts.version, MOD_MIN_CLAUDE)) return {};
  if (!opts.dir || !fs.existsSync(opts.dir)) return {};
  const theirs = opts.base.CLAUDE_CODE_PLUGIN_DIRS;
  return {
    CLAUDE_CODE_PLUGIN_DIRS: theirs ? `${theirs}${path.delimiter}${opts.dir}` : opts.dir,
    CLAUDE_CODE_ENABLE_FUNCTION_HOOKS: '1',
  };
}

/** Which claude a launch runs: the agent's own CLI path, else the one Settings names, else `claude` on the launch's PATH. */
interface WhichClaude {
  cliPath?: string;
  settingsPath: string | undefined;
  envPath: string;
  /** The folder it runs in: asdf's and volta's launchers start the version that folder names. */
  cwd: string;
}

const commandOf = (which: WhichClaude) => which.cliPath || which.settingsPath || 'claude';

/** The folder a launch runs in: the one it was given, or the home when that one is gone, as a terminal opens. */
const folderOf = (cwd: string) => (fs.existsSync(cwd) ? path.resolve(cwd) : os.homedir());

/**
 * The version a launcher's place says, for claude itself only: its native installer's, or its own npm package's. Null
 * for any other, which is asked: a package of another name that starts claude has a version of its own, not claude's.
 */
function versionByPlace(launcher: string): string | null {
  const install = classifyInstall(launcher);
  return install.kind === 'native' || (install.kind === 'npm' && install.pkg === '@anthropic-ai/claude-code') ? install.version : null;
}

/**
 * The version of the claude a launch runs, read the way the updater reads it
 * (cli-updater.ts): its launcher followed to the native installer's
 * versions/<x.y.z> (itself a link into versions/bundles since 2.1.347 on a
 * Mac) or the manifest of claude's npm package. For any other launcher, what it
 * answered when it was asked in that folder (askClaudeVersion). Null when none
 * is found or its version is not known.
 */
export function launchedClaudeVersion(which: WhichClaude): string | null {
  const launcher = locate(commandOf(which), which.envPath);
  if (!launcher) return null;
  try {
    return versionByPlace(launcher) ?? answerOf(launcher, which.cwd);
  } catch {
    return null;
  }
}

/** How long a launch waits for its launcher's answer, from the moment it was asked for. */
const WAIT_MS = 3_000;

/** How long a launcher has to answer: past the launch's wait, its answer is for the next one. */
const ASK_MS = 8_000;

/**
 * What each launcher answered to `--version`, for the file it was then. By the launcher's own path: volta's are all links
 * to one program, which answers by the name it is started under. And by the folder it was asked in (askedKey), whose
 * files may name the version it starts, or none. In memory only, so a claude updated behind an unchanged script is read
 * again at Tars's next start. One that gave no version is not here: the next launch asks it again.
 */
const asked = new Map<string, { file: string; version: string }>();

/** What is being asked now, for launches together to share: over at the answer, or once the launch has waited enough. */
const asking = new Map<string, Promise<void>>();

/** The last question put to each launcher: the next one, for another folder, waits its turn. */
const lastQuestion = new Map<string, Promise<void>>();

const askedKey = (launcher: string, cwd: string) => `${launcher}\0${folderOf(cwd)}`;

/** The file a launcher starts, as it is now. */
function fileOf(launcher: string): string {
  const real = fs.realpathSync(launcher);
  const { mtimeMs, size } = fs.statSync(real);
  return `${real}\0${mtimeMs}\0${size}`;
}

/** What a launcher said in that folder, unless its file has changed since. */
function answerOf(launcher: string, cwd: string): string | null {
  const known = asked.get(askedKey(launcher, cwd));
  return known?.file === fileOf(launcher) ? known.version : null;
}

/**
 * What tells a CLI which agent of Tars it is, or that a claude started it: none of it is a version's business. In Tars's
 * own environment only when an agent started it, as in development.
 */
const AGENT_VARIABLES = [
  'CLAUDE_AGENT_ID', 'CLAUDE_AGENT_NAME', 'CLAUDE_PROJECT_PATH', 'CLAUDE_SKILLS', 'CLAUDE_MGR_API_TOKEN', 'CLAUDE_MGR_API_TOKEN_FILE',
  'TARS_ENDPOINT_TOKEN', 'CLAUDE_PID', 'CLAUDECODE',
];

/** Those, and whatever else carries the terminal's token for a model server: ANTHROPIC_AUTH_TOKEN, a CLI's configuration. */
function withoutAgent(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const token = env.TARS_ENDPOINT_TOKEN;
  const kept = Object.entries(env).filter(([name, value]) => !AGENT_VARIABLES.includes(name) && !(token && value?.includes(token)));
  return Object.fromEntries(kept) as NodeJS.ProcessEnv;
}

/** `2.1.312 (Claude Code)`, a line of its own: another program's version is never taken for claude's. */
const CLAUDE_VERSION = /^(\d+\.\d+\.\d+\S*) \(Claude Code\)\s*$/m;

/** What `promise`, which never rejects, gives; undefined once `ms` have passed. */
function within<T>(ms: number, promise: Promise<T>): Promise<T | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    void promise.then((value) => { clearTimeout(timer); resolve(value); });
  });
}

/**
 * `<command> --version`, null when it gives no version of claude. In the agent's folder and with the environment Tars's
 * terminals get, as the launch runs it, but for what names an agent: a launcher that starts claude whatever it is asked
 * must not post as one. Ended at ASK_MS, and by the quit (probeVersion).
 */
async function versionSaidBy(command: string, envPath: string, cwd: string): Promise<string | null> {
  const env = withoutAgent(withPath(process.env, envPath, process.platform) as NodeJS.ProcessEnv);
  const said = probeVersion(command, env, ASK_MS, folderOf(cwd))
    .then(({ stdout }) => CLAUDE_VERSION.exec(stdout)?.[1] ?? null, () => null);
  // One that left its output open to a program of its own never reads as over: given up once its end had its time.
  const version = await within(ASK_MS + 2 * END_GRACE_MS, said) ?? null;
  if (!version) console.warn(`[state-mod] ${command} --version gave no Claude Code version: its agents start without the state mod`);
  return version;
}

/**
 * Before a launch: asks its claude's launcher `--version` when the place it is in says none (a script of the user's,
 * pnpm, bun, volta, asdf, npm without -g, another npm package: BAC-919), for launchedClaudeVersion to read. Kept per file
 * and folder; launches together share one question, and a launcher answers one at a time. The launch waits WAIT_MS at
 * most, however many times it asks: a slower answer comes behind it, for the next launch.
 */
export async function askClaudeVersion(which: WhichClaude): Promise<void> {
  const launcher = locate(commandOf(which), which.envPath);
  if (!launcher || versionByPlace(launcher) || answerOf(launcher, which.cwd)) return;
  const file = fileOf(launcher);
  const key = askedKey(launcher, which.cwd);
  const underWay = `${key}\0${file}`;
  let waited = asking.get(underWay);
  if (!waited) {
    const question = (lastQuestion.get(launcher) ?? Promise.resolve()).then(async () => {
      const version = await versionSaidBy(commandOf(which), which.envPath, which.cwd).catch(() => null);
      if (version) asked.set(key, { file, version });
      asking.delete(underWay);
    });
    lastQuestion.set(launcher, question);
    waited = within(WAIT_MS, question);
    asking.set(underWay, waited);
  }
  await waited;
}

/**
 * What every start of an agent's terminal waits for before spawnAgentPty, which does not wait: nothing for another CLI,
 * a claude whose place says its version or one whose launcher has said it for that folder, 3 s at most otherwise. Never
 * rejects: a launch does not fail for want of the mod.
 */
export async function claudeVersionBeforeLaunch(binaryName: string, cliPath: string | undefined, cwd: string): Promise<void> {
  if (binaryName !== 'claude') return;
  try {
    const { cliPaths } = readAppSettingsFromDisk();
    await askClaudeVersion({ cliPath, settingsPath: cliPaths?.claude, envPath: buildFullPath(cliPathDirs(cliPaths)), cwd });
  } catch { /* no version, no mod */ }
}

/** The claude a project's agents run, as Settings and Tars's own PATH name it: null when it cannot be told. */
export function installedClaudeVersion(project: string): string | null {
  const { cliPaths } = readAppSettingsFromDisk();
  return launchedClaudeVersion({ settingsPath: cliPaths?.claude, envPath: buildFullPath(cliPathDirs(cliPaths)), cwd: project });
}

/** Where the mod ships: beside the bundled MCP servers in a packaged app (extraResources), the repository's root otherwise. */
function shippedStateModDir(): string {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'mods', 'tars-state')
    : path.join(app.getAppPath(), 'mods', 'tars-state');
}

function setTree(dir: string, dirMode: number, fileMode: number): void {
  fs.chmodSync(dir, dirMode);
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) setTree(p, dirMode, fileMode);
    else fs.chmodSync(p, fileMode);
  }
}

/** What Claude Code writes into a mod's folder at every load (measured on 2.1.289). */
const CLAUDE_WRITES = [['.claude-plugin', 'types'], ['tsconfig.json']];

/**
 * Copies the shipped mod to `target`, replacing what an earlier launch left
 * there. Measured on claude 2.1.289 (the Audit's delta gate of #308): Claude
 * Code writes `.claude-plugin/types/` and a tsconfig into a mod's folder at
 * every load, which from `process.resourcesPath` is inside the signed
 * Tars.app. In the copy the files are read-only and those two paths are empty
 * read-only folders already, so nothing can be written into the one or in
 * place of the other; the folders stay writable, so an ordinary recursive
 * delete still removes the copy (read-only folders made vitest's throwaway
 * home and every sandbox fail to clean up). Null, and no folder, when the
 * copy fails: the launch goes on without the mod.
 */
export function installStateMod(source: string, target: string): string | null {
  try {
    if (fs.existsSync(target)) {
      setTree(target, 0o755, 0o644);
      fs.rmSync(target, { recursive: true, force: true });
    }
    if (!fs.statSync(source).isDirectory()) return null;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    // What the mod ships, not what claude wrote beside it in a folder it
    // could write to (the repository's, in a dev run): its declarations and
    // a tsconfig.
    const written = new Set(CLAUDE_WRITES.map(parts => path.join(source, ...parts)));
    fs.cpSync(source, target, { recursive: true, filter: from => !written.has(from) });
    setTree(target, 0o755, 0o444);
    for (const parts of CLAUDE_WRITES) {
      const sentinel = path.join(target, ...parts);
      fs.mkdirSync(sentinel, { recursive: true });
      fs.chmodSync(sentinel, 0o555);
    }
    return target;
  } catch (err) {
    console.warn(`[state-mod] could not install the mod at ${target}: ${err instanceof Error ? err.message : String(err)}`);
    try {
      if (fs.existsSync(target)) {
        setTree(target, 0o755, 0o644);
        fs.rmSync(target, { recursive: true, force: true });
      }
    } catch { /* nothing more to do: the folder is not handed */ }
    return null;
  }
}

let installed: string | null | undefined;

/**
 * The folder handed to claude: a read-only copy of the shipped mod in Tars's
 * own userData, made once per run. Not the bundle, which claude would write
 * into, and not ~/.tars, which every agent is handed and could change the
 * code that runs inside every other agent's claude. Empty when it could not
 * be made, and stateModEnv then hands nothing.
 */
export function stateModDir(): string {
  if (installed === undefined) installed = installStateMod(shippedStateModDir(), path.join(app.getPath('userData'), 'mods', 'tars-state'));
  return installed ?? '';
}

/**
 * What an agent terminal's launch adds (spawnAgentPty): the mod for a claude
 * at the measured version or newer, nothing otherwise. Never throws: a launch
 * does not fail for want of the mod, it keeps today's path.
 */
export function stateModLaunchEnv(binaryName: string, env: Record<string, string | undefined>, cliPath: string | undefined, cwd: string): Record<string, string> {
  if (binaryName !== 'claude') return {};
  try {
    const version = launchedClaudeVersion({ cliPath, settingsPath: readAppSettingsFromDisk().cliPaths?.claude, envPath: getPath(env, process.platform) ?? '', cwd });
    return stateModEnv({ binaryName, version, dir: stateModDir(), base: env });
  } catch {
    return {};
  }
}

/** Each agent's session that runs the mod, and its last heartbeat. In memory only. */
const sessions = new Map<string, { sessionId: string; at: number; tool: string | null }>();

/** The mod registered this session for this agent: the shell hooks' four posts are set aside for it. */
export function noteModSession(agentId: string, sessionId: string, at: number = Date.now()): void {
  sessions.set(agentId, { sessionId, at, tool: null });
}

export function modRunsSession(agentId: string, sessionId: string | undefined): boolean {
  return !!sessionId && sessions.get(agentId)?.sessionId === sessionId;
}

/** A heartbeat, kept only for the agent's mod session. */
export function noteModBeat(agentId: string, sessionId: string, tool: string | null, at: number = Date.now()): boolean {
  const known = sessions.get(agentId);
  if (!known || known.sessionId !== sessionId) return false;
  sessions.set(agentId, { sessionId, at, tool });
  return true;
}

export function modBeatFor(agentId: string): { sessionId: string; at: number; tool: string | null } | undefined {
  return sessions.get(agentId);
}

/** Test seam. */
export function resetStateMod(): void {
  sessions.clear();
  asked.clear();
  asking.clear();
  lastQuestion.clear();
}
