import * as fs from 'fs';
import * as path from 'path';
import { probeCli, probeVersion } from '../core/version-probe';
import { resolveCliBinary } from '../platform';
import { codexLoginStatus } from '../providers/codex-cli';
import { updatesOffEnv } from '../providers/updates-off';
import type { AppSettings, ProgramSignIn, ProgramSignInId } from '../types';
import { versionAtLeast } from '../utils/version';
import { cliKeyOf, keyEnvFor } from './cli-keys';
import type { HermesSessionState } from './hermes-session-watch';

export type { ProgramSignIn } from '../types';

/**
 * Whether each program is ready, not signed in, not installed, or not known (3.0.0): one shape for all of them, Hermes
 * included, for the window's `programs` channels.
 *
 * Each program answers for itself, by the one command it has for that; Tars opens no sign-in file. What it prints can name
 * the account or show a piece of a key: it is matched here, and never kept, logged or passed on. Tars runs only the status
 * command a program documents, never one that signs in, lists models or starts an agent; a program without one is `unknown`.
 * "Not signed in" is said only on the program's own words.
 *
 * Asked: `claude auth status`, `codex login status`, `agy login --status`, `pi auth check`. Not asked: Qwen Code and Amp
 * have no command for it; `opencode auth list` and `kilo auth list` may write or start a server, and both programs have
 * models that need no sign-in, so an empty list proves nothing; `grok models` starts its agent.
 */
const PROGRAMS: Readonly<Record<ProgramSignInId, { pathKey: string } | { command: string }>> = {
  claude: { pathKey: 'claude' },
  codex: { pathKey: 'codex' },
  antigravity: { pathKey: 'antigravity' },
  'qwen-code': { pathKey: 'qwencode' },
  opencode: { pathKey: 'opencode' },
  kilo: { pathKey: 'kilo' },
  pi: { pathKey: 'pi' },
  grok: { pathKey: 'grok' },
  amp: { pathKey: 'amp' },
  // Not among the CLIs Tars detects: looked for on the PATH by their command.
  cursor: { command: 'cursor-agent' },
  copilot: { command: 'copilot' },
  devin: { command: 'devin' },
  vibe: { command: 'vibe' },
  hermes: { command: 'hermes' },
};

export const PROGRAM_IDS = Object.keys(PROGRAMS) as ProgramSignInId[];
const isProgram = (id: unknown): id is ProgramSignInId => typeof id === 'string' && Object.hasOwn(PROGRAMS, id);

/** The longest a program is waited for; its sign-in is then `unknown`. */
const LIMIT_MS = 20_000;
/** How long an answer is shown without asking again, and how long one that says "not signed in" is. */
const FRESH_MS = 60_000;
const SIGNED_OUT_FRESH_MS = 5_000;

type Answer = Pick<ProgramSignIn, 'state' | 'by' | 'plan'>;
type Paths = Partial<Record<string, string>>;
interface Asked { file: string; version: string | null; env: NodeJS.ProcessEnv; ms: number }

const UNKNOWN: Answer = { state: 'unknown' };
const SIGNED_OUT: Answer = { state: 'not-signed-in' };

export interface ProgramSignInDeps {
  /** Where the detection found each CLI, '' or nothing for one that is absent; `afresh` looks again. */
  paths: (afresh: boolean) => Promise<Paths>;
  /** The environment the programs are asked in: an agent's PATH. */
  env: () => NodeJS.ProcessEnv;
  home: () => string;
  codexHome: () => string;
  settings: () => Partial<AppSettings>;
  /** Claude Code's sign-in over the accounts its agents may start on; `afresh` asks it again. */
  claude: (afresh: boolean) => Promise<{ signedIn: boolean | null; plan?: string | null }>;
  hermes: () => Pick<HermesSessionState, 'session' | 'version'> | undefined;
  announce: (program: ProgramSignIn) => void;
  now?: () => number;
  limitMs?: number;
}

/** The first version each command is in (codex's is not known). An older one could take its words for a task. */
const CLAUDE_AUTH_STATUS = '2.1.41';
const AGY_LOGIN_STATUS = '1.5.28';
const PI_AUTH_CHECK = '0.84.1';

/** Exit 0 signed in, 1 otherwise (Google's own words), which a failure may share: only its words say "signed out". */
async function askAgy({ file, version, env, ms }: Asked): Promise<Answer> {
  if (!version || !versionAtLeast(version, AGY_LOGIN_STATUS)) return UNKNOWN;
  const { code, stdout, stderr } = await probeCli(file, ['login', '--status'], { ...env, ...updatesOffEnv('agy') }, ms, 'agy login --status');
  if (code === 0) return { state: 'ready', by: 'account' };
  return code === 1 && /\bnot (?:signed|logged) in\b/i.test(`${stdout}${stderr}`) ? SIGNED_OUT : UNKNOWN;
}

/** The provider pi starts on, from its settings, which hold no key. */
function piProvider(home: string, env: NodeJS.ProcessEnv): string | null {
  try {
    const file = path.join(env.PI_CODING_AGENT_DIR || path.join(home, '.pi', 'agent'), 'settings.json');
    const named = (JSON.parse(fs.readFileSync(file, 'utf8')) as { defaultProvider?: unknown } | null)?.defaultProvider;
    return typeof named === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(named) ? named : null;
  } catch {
    return null;
  }
}

/** pi answers for one provider: ready there is ready, and not ready there says nothing of the others. */
async function askPi({ file, version, env, ms }: Asked, home: string): Promise<Answer> {
  const provider = piProvider(home, env);
  if (!provider || !version || !versionAtLeast(version, PI_AUTH_CHECK)) return UNKNOWN;
  const { code, stdout } = await probeCli(
    file, ['auth', 'check', '--provider', provider, '--json', '--no-refresh'], { ...env, ...updatesOffEnv('pi'), PI_OFFLINE: '1' }, ms, 'pi auth check',
  );
  if (code !== 0) return UNKNOWN;
  try {
    const said = JSON.parse(stdout) as { status?: unknown; authType?: unknown } | null;
    if (said?.status !== 'ready') return UNKNOWN;
    return said.authType === 'oauth' ? { state: 'ready', by: 'account' } : said.authType === 'api_key' ? { state: 'ready', by: 'key' } : { state: 'ready' };
  } catch {
    return UNKNOWN;
  }
}

async function askCodex({ file, env, ms }: Asked, home: string): Promise<Answer> {
  const login = await codexLoginStatus(file, home, env, ms);
  return login === undefined ? UNKNOWN : login === 'none' ? SIGNED_OUT : { state: 'ready', by: login };
}

/** The plan as a word ("max" is "Max"), or nothing: an address or anything longer is no plan. */
function planWord(plan: string | null | undefined): string | undefined {
  return plan && /^[a-z][a-z0-9 +-]{0,29}$/i.test(plan) ? plan[0].toUpperCase() + plan.slice(1) : undefined;
}

/** Whether the file is there to start, and the version it answers, the number alone. */
async function versionOf(file: string, env: NodeJS.ProcessEnv, ms: number): Promise<{ found: boolean; version: string | null }> {
  if (!resolveCliBinary(file, env, process.platform).ok) return { found: false, version: null };
  try {
    const { stdout, stderr } = await probeVersion(file, env, ms);
    return { found: true, version: /\d+\.\d+[\w.+-]*/.exec(stdout || stderr)?.[0] ?? null };
  } catch (err) {
    return { found: (err as NodeJS.ErrnoException).code !== 'ENOENT', version: null };
  }
}

export function createProgramSignIns(deps: ProgramSignInDeps) {
  const now = deps.now ?? Date.now;
  const limitMs = deps.limitMs ?? LIMIT_MS;
  const known = new Map<ProgramSignInId, ProgramSignIn>();
  const askedAt = new Map<ProgramSignInId, number>();
  const running = new Map<ProgramSignInId, Promise<void>>();
  const again = new Map<ProgramSignInId, Promise<void>>();
  /** A page asked for the list: before that, no program is started. */
  let wanted = false;

  const list = () => PROGRAM_IDS.flatMap(id => known.get(id) ?? []);

  async function answerOf(id: ProgramSignInId, asked: Asked, afresh: boolean): Promise<Answer> {
    const cli = cliKeyOf(id);
    if (cli && Object.keys(keyEnvFor(cli, deps.settings(), { homeDir: deps.home() })).length > 0) return { state: 'ready', by: 'key' };
    switch (id) {
      case 'claude': {
        if (!asked.version || !versionAtLeast(asked.version, CLAUDE_AUTH_STATUS)) return UNKNOWN;
        const { signedIn, plan } = await deps.claude(afresh);
        return signedIn ? { state: 'ready', by: 'account', plan: planWord(plan) } : signedIn === false ? SIGNED_OUT : UNKNOWN;
      }
      case 'codex': return askCodex(asked, deps.codexHome());
      case 'antigravity': return askAgy(asked);
      case 'pi': return askPi(asked, deps.home());
      default: return UNKNOWN;
    }
  }

  /** One program, within its time. What is known of it by then is kept: its version, when only its sign-in is late. */
  async function look(id: ProgramSignInId, paths: () => Promise<Paths>, afresh: boolean): Promise<ProgramSignIn> {
    const until = Date.now() + limitMs;
    const left = () => Math.max(1, until - Date.now());
    let seen: ProgramSignIn = { id, state: 'unknown', version: null };
    const read = async (): Promise<ProgramSignIn> => {
      const program = PROGRAMS[id];
      const file = 'command' in program ? program.command : (await paths())[program.pathKey];
      const env = deps.env();
      const { found, version } = file ? await versionOf(file, env, left()) : { found: false, version: null };
      if (id === 'hermes') return hermesOf(found, version);
      if (!file || !found) return { id, state: 'not-installed', version: null };
      seen = { ...seen, version };
      const { state, by, plan } = await answerOf(id, { file, version, env, ms: left() }, afresh);
      return { ...seen, state, ...(by ? { by } : {}), ...(plan ? { plan } : {}) };
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<ProgramSignIn>(resolve => { timer = setTimeout(() => resolve(seen), limitMs); });
    try {
      return await Promise.race([read(), late]);
    } catch {
      return seen;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Hermes, here or on a linked machine: signed in, or one that asks for no sign-in and answered. Linked and silent, it is
   *  not known, and said not to answer when it is not on this computer. */
  function hermesOf(found: boolean, version: string | null): ProgramSignIn {
    const is = deps.hermes();
    const at = { id: 'hermes' as const, version: is?.version ?? version };
    if (is?.session === 'signed-in') return { ...at, state: 'ready', by: 'account' };
    if (is?.session === 'signed-out') return { ...at, state: 'not-signed-in' };
    if (is?.session === 'none' && is.version) return { ...at, state: 'ready' };
    if (is?.session === 'unreachable' && !found) return { ...at, state: 'unknown', noAnswer: true };
    return found ? { ...at, state: 'unknown' } : { id: 'hermes', state: 'not-installed', version: null };
  }

  function start(id: ProgramSignInId, paths: () => Promise<Paths>, afresh: boolean): Promise<void> {
    const run = look(id, paths, afresh).then(program => {
      const before = known.get(id);
      known.set(id, program);
      askedAt.set(id, now());
      if (JSON.stringify(before) !== JSON.stringify(program)) deps.announce(program);
    }).finally(() => { running.delete(id); });
    running.set(id, run);
    return run;
  }

  /** Asks now, or once more after the run under way, which may have read what has just changed; one such run at most. */
  function ask(id: ProgramSignInId, paths: () => Promise<Paths>, afresh: boolean): Promise<void> {
    const under = running.get(id);
    if (!under) return start(id, paths, afresh);
    let next = again.get(id);
    if (!next) {
      next = under.then(() => { again.delete(id); return start(id, paths, afresh); });
      again.set(id, next);
    }
    return next;
  }

  /** The detection, asked once for all the programs of one look. */
  function detection(afresh: boolean): () => Promise<Paths> {
    let found: Promise<Paths> | undefined;
    return () => (found ??= deps.paths(afresh));
  }

  const isStale = (id: ProgramSignInId) => {
    const at = askedAt.get(id);
    return at === undefined || now() - at >= (known.get(id)?.state === 'not-signed-in' ? SIGNED_OUT_FRESH_MS : FRESH_MS);
  };
  const askStale = (ids: ProgramSignInId[]) => {
    const paths = detection(false);
    for (const id of ids) if (!running.has(id) && isStale(id)) void ask(id, paths, known.get(id)?.state === 'not-signed-in');
  };

  return {
    /** What is known now, a program not asked yet left out; the ones to ask are, and `announce` says them. */
    signIns(): ProgramSignIn[] {
      wanted = true;
      askStale(PROGRAM_IDS);
      return list();
    },
    /** One program asked again, or all of them, looked for again too. */
    async refresh(id?: ProgramSignInId): Promise<ProgramSignIn[]> {
      if (id !== undefined && !isProgram(id)) throw new Error('No program of that name.');
      wanted = true;
      const paths = detection(true);
      await Promise.all((id ? [id] : PROGRAM_IDS).map(p => ask(p, paths, true)));
      return list();
    },
    /** Its key, or its sign-in as Tars reads it elsewhere, has just changed. */
    changed(id: string): void {
      if (wanted && isProgram(id)) void ask(id, detection(false), false);
    },
    /** The programs were looked for again, or a path was set. */
    installed(): void {
      if (!wanted) return;
      const paths = detection(false);
      for (const id of PROGRAM_IDS) void ask(id, paths, false);
    },
    /** The window is back at the front, perhaps from the terminal a sign-in was made in. */
    whenShown(): void {
      if (wanted) askStale(PROGRAM_IDS.filter(id => known.get(id)?.state === 'not-signed-in'));
    },
    /** Resolves once nothing is being asked. */
    async idle(): Promise<void> {
      while (running.size || again.size) await Promise.all([...running.values(), ...again.values()]);
    },
  };
}

export type ProgramSignIns = ReturnType<typeof createProgramSignIns>;

/** The one main.ts makes, told of a key, an install or Hermes's session by whoever changes them. */
let current: ProgramSignIns | null = null;

export function setProgramSignIns(programs: ProgramSignIns | null): void {
  current = programs;
}

export function programSignIns(): ProgramSignIns | null {
  return current;
}
