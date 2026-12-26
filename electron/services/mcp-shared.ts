import { spawn, type ChildProcess } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { updateSharedJsonSync, type SharedJsonOutcome } from '../utils/shared-file';

/**
 * Tars's MCP servers shared between agents (2.0.5, lot 3 item G, the second step; reports/lot3-shared-mcp-servers-2810.md).
 *
 * Measured on 28/10: 19 agents ran 133 copies of the seven servers, 20 to 25 MB each, 2.75 GB in all. Six of them keep
 * nothing between calls (each call is a request to Tars's API with its agent's token), so one process each serves
 * every agent:
 * - Tars starts it with TARS_MCP_SHARED=1 (mcp-shared/src/shared-host.ts), writes a secret on its stdin, and reads
 *   the loopback port it listens on from its stdout. It ends when Tars closes its stdin, and is started again when it
 *   ends on its own.
 * - An agent's CLI reaches it through Tars's API, /api/mcp/<server> (api-routes/mcp-routes.ts): authenticated like
 *   every route under /api/, so the caller is the agent its own token names, and Tars hands the server that agent's
 *   identity from its fleet. The token is in no command line and no file: claude's config names the variable, and
 *   claude expands it from its own environment (measured on 2.1.312).
 * - Tars's own telegram server is gone since 2.0.5 (Telegram goes through Hermes, services/hermes-relay-switch.ts):
 *   the six above are every server Tars ships.
 * - The CLIs that cannot read such an entry (codex, gemini, qwen, opencode, kilo, pi, amp, grok) keep their per-agent
 *   copies, registered as before.
 */

/** The servers one process serves for every agent: all six Tars ships. */
export const SHARED_MCP_SERVERS: readonly string[] = [
  'claude-mgr-orchestrator', 'tars-memory', 'claude-mgr-kanban', 'claude-mgr-vault', 'dorothy-socialdata', 'dorothy-x',
];

/**
 * An orchestrator's only (the owner's decision of 28/10): never in a worker's role file, and refused to one at the door.
 * `claude-mgr-telegram` is no longer shipped; it stays listed so a stale entry a 2.0.4 left never reaches a worker.
 */
export const ORCHESTRATOR_ONLY_MCP: readonly string[] = ['claude-mgr-telegram', 'dorothy-x'];

/** Each shared server's folder in the app's resources: how Tars's own per-agent copy is told from one the owner added. */
const BUNDLE_DIR: Record<string, string> = {
  'claude-mgr-orchestrator': 'mcp-orchestrator', 'tars-memory': 'mcp-memory', 'claude-mgr-kanban': 'mcp-kanban',
  'claude-mgr-vault': 'mcp-vault', 'dorothy-socialdata': 'mcp-socialdata', 'dorothy-x': 'mcp-x',
};

type Target = { port: number; secret: string };
type Timings = { startWaitMs: number; healthyMs: number; backoffMs: readonly number[] };
type Host = {
  child?: ChildProcess;
  target?: Target;
  /** When a failed start happened, in the last minute: five of them and the server is given up for now. */
  failures: number[];
  /** Failed starts since the server last stayed healthy: five of them and it is given up, even if slower than a minute. */
  consecutiveFailures: number;
  /** How many backoff waits have been used since the server gave up: 0 while it is not in the backoff. */
  giveUpLevel: number;
  /** True while claude's role files hold its per-agent copy instead of the shared entry (from onGiveUp to onReturn). */
  givenUp: boolean;
  /** True when the role files may hold a per-agent copy and the shared entry must come back once it is healthy. */
  needsReturn: boolean;
  stopping: boolean;
  bundle: string;
  onGiveUp?: (name: string) => void;
  onReturn?: (name: string) => void;
  retryTimer?: NodeJS.Timeout;
  healthyTimer?: NodeJS.Timeout;
};
const hosts = new Map<string, Host>();
const tests = new Map<string, Target | undefined>();

/** Where a shared server answers Tars, or undefined while it is not running. */
export function sharedMcpTarget(name: string): Target | undefined {
  if (tests.has(name)) return tests.get(name);
  return hosts.get(name)?.target;
}

/** Test seam: a stand-in of a running server, or none. */
export function setSharedMcpTarget(name: string, target: Target | undefined): void {
  tests.set(name, target);
}

const RESTARTS_PER_MINUTE = 5;
const DEFAULT_TIMINGS: Timings = {
  startWaitMs: 15_000,
  // A server that stays up this long has its failed starts and its backoff forgotten ("a few minutes of good health").
  healthyMs: 3 * 60_000,
  // After five deaths in a minute: 5 s, 15 s, 30 s, then 60 s for every retry, so a broken bundle never spins.
  backoffMs: [5_000, 15_000, 30_000, 60_000],
};
let timings: Timings = DEFAULT_TIMINGS;

/** Test seam: the waits of the restart policy (stopSharedMcp puts the defaults back). */
export function setSharedMcpTimingsForTest(override?: Partial<Timings>): void {
  timings = override
    ? { ...DEFAULT_TIMINGS, ...override, backoffMs: override.backoffMs?.length ? [...override.backoffMs] : DEFAULT_TIMINGS.backoffMs }
    : DEFAULT_TIMINGS;
}

function clearHostTimers(host: Host): void {
  if (host.retryTimer) { clearTimeout(host.retryTimer); host.retryTimer = undefined; }
  if (host.healthyTimer) { clearTimeout(host.healthyTimer); host.healthyTimer = undefined; }
}

function delayText(ms: number): string {
  return ms % 1000 === 0 ? `${ms / 1000} s` : `${ms} ms`;
}

/** A start that said its port: once it has stayed up long enough, the count and the backoff are forgotten. */
function onStarted(name: string, host: Host): void {
  if (host.healthyTimer) clearTimeout(host.healthyTimer);
  host.healthyTimer = setTimeout(() => {
    host.healthyTimer = undefined;
    if (host.stopping) return;
    host.failures = [];
    host.consecutiveFailures = 0;
    host.giveUpLevel = 0;
    if (host.givenUp || host.needsReturn) {
      host.givenUp = false;
      console.warn(`[mcp-shared] ${name} is healthy again: its shared entries come back`);
      try {
        host.onReturn?.(name);
        host.needsReturn = false;
      } catch (err) {
        console.warn(`[mcp-shared] ${name}: its shared entries could not be written, tried again in ${delayText(timings.healthyMs)}:`, err);
        host.needsReturn = true;
        onStarted(name, host);
      }
    }
  }, timings.healthyMs);
  host.healthyTimer.unref?.();
}

/**
 * A server ended on its own (or did not start): restart it at once, or, once it has failed five times without staying
 * healthy, give up for now and retry with a growing, bounded delay until a healthy stretch resets it. The retry is
 * scheduled before anybody is told: a write of claude's files that fails (a full disk) must not leave the server down.
 */
function scheduleRestart(name: string, host: Host, env: { apiUrl: string; instanceId: string }, code: number | null): void {
  if (host.healthyTimer) { clearTimeout(host.healthyTimer); host.healthyTimer = undefined; }
  const now = Date.now();
  host.failures = host.failures.filter(t => now - t < 60_000);
  host.failures.push(now);
  host.consecutiveFailures += 1;
  const givenUp = host.giveUpLevel > 0 || host.failures.length >= RESTARTS_PER_MINUTE || host.consecutiveFailures >= RESTARTS_PER_MINUTE;
  if (!givenUp) {
    console.warn(`[mcp-shared] ${name} ended (${code}): started again`);
    void startOne(name, host, env);
    return;
  }
  const delay = timings.backoffMs[Math.min(host.giveUpLevel, timings.backoffMs.length - 1)];
  host.giveUpLevel += 1;
  if (host.retryTimer) clearTimeout(host.retryTimer);
  host.retryTimer = setTimeout(() => {
    host.retryTimer = undefined;
    if (host.stopping || hosts.get(name) !== host) return;
    console.warn(`[mcp-shared] ${name} started again after ${delayText(delay)}`);
    void startOne(name, host, env);
  }, delay);
  host.retryTimer.unref?.();
  if (host.givenUp) return;
  host.givenUp = true;
  host.needsReturn = true;
  console.warn(`[mcp-shared] ${name} ended ${RESTARTS_PER_MINUTE} times without staying healthy (last ${code}): given up for now, retried in ${delayText(delay)}`);
  try {
    // Its entries go, and claude gets its per-agent copy back (the Audit's L1 on #541).
    host.onGiveUp?.(name);
  } catch (err) {
    // Asked for again if the retry fails too.
    host.givenUp = false;
    console.warn(`[mcp-shared] ${name}: claude's per-agent copy could not be written:`, err);
  }
}

function startOne(name: string, host: Host, env: { apiUrl: string; instanceId: string }): Promise<boolean> {
  const secret = crypto.randomBytes(32).toString('hex');
  // On the app's own Node (as tars-slot and the hooks run), with nothing of Tars's environment but what it needs: no
  // agent's identity and no token, which come with each call.
  const childEnv: NodeJS.ProcessEnv = {
    NODE_ENV: process.env.NODE_ENV, PATH: process.env.PATH ?? '', HOME: os.homedir(), ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    ELECTRON_RUN_AS_NODE: '1', TARS_MCP_SHARED: '1', CLAUDE_MGR_API_URL: env.apiUrl, TARS_INSTANCE_ID: env.instanceId,
  };
  let child: ChildProcess;
  try {
    child = spawn(process.execPath, [host.bundle], {
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch (err) {
    // Node throws some refusals of the system instead of emitting them: a death like any other.
    console.warn(`[mcp-shared] ${name} did not start:`, err);
    host.child = undefined;
    host.target = undefined;
    if (!host.stopping) scheduleRestart(name, host, env, null);
    return Promise.resolve(false);
  }
  host.child = child;
  host.target = undefined;
  if (host.healthyTimer) { clearTimeout(host.healthyTimer); host.healthyTimer = undefined; }
  child.stdin?.write(`${secret}\n`);
  child.stderr?.on('data', d => console.log(`[mcp-shared] ${name}: ${String(d).trim()}`));
  return new Promise<boolean>(resolve => {
    let said = '';
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(ok);
    };
    const failed = (code: number | null) => {
      finish(false);
      if (host.child !== child) return;
      host.child = undefined;
      host.target = undefined;
      if (host.stopping) return;
      scheduleRestart(name, host, env, code);
    };
    timer = setTimeout(() => {
      if (host.child !== child) return;
      console.warn(`[mcp-shared] ${name} did not say its port in ${delayText(timings.startWaitMs)}: killed, started again later`);
      child.kill();
      failed(null);
    }, timings.startWaitMs);
    timer.unref?.();
    child.stdout?.on('data', d => {
      if (host.child !== child) return;
      said += d;
      const m = /listening (\d+)/.exec(said);
      if (m && !host.target) {
        host.target = { port: Number(m[1]), secret };
        finish(true);
        onStarted(name, host);
      }
    });
    child.on('error', err => { console.warn(`[mcp-shared] ${name} did not start:`, err); failed(null); });
    child.on('exit', code => { failed(code); });
  });
}

/**
 * Starts every shared server whose bundle is there and is not running yet; resolves with those that answer.
 * `bundles` names each server's bundle (mcp-orchestrator.ts resolves them under the app's resources).
 */
export async function ensureSharedMcp(
  bundles: Record<string, string>,
  env: { apiUrl: string; instanceId: string },
  /** A server that gives up after its start: what the registration does then. */
  onGiveUp?: (name: string) => void,
  /** A server that gave up and has stayed healthy long enough: its shared entries come back. */
  onReturn?: (name: string) => void,
): Promise<string[]> {
  const running: string[] = [];
  await Promise.all(SHARED_MCP_SERVERS.map(async name => {
    const bundle = bundles[name];
    if (!bundle || !fs.existsSync(bundle)) return;
    const existing = hosts.get(name);
    if (existing?.target && existing.bundle === bundle) { running.push(name); return; }
    if (existing) {
      clearHostTimers(existing);
      existing.stopping = true;
      existing.child?.kill();
    }
    const host: Host = {
      bundle, failures: [], consecutiveFailures: 0, giveUpLevel: 0, givenUp: false, needsReturn: false, stopping: false,
      ...(onGiveUp ? { onGiveUp } : {}), ...(onReturn ? { onReturn } : {}),
    };
    hosts.set(name, host);
    if (await startOne(name, host, env)) running.push(name);
    else if (hosts.get(name) === host) host.needsReturn = true;
  }));
  return running;
}

/** The quit: every shared server is told by its stdin closing, and stopped by its own pid. */
export function stopSharedMcp(): void {
  for (const host of hosts.values()) {
    host.stopping = true;
    clearHostTimers(host);
    host.child?.stdin?.end();
    host.child?.kill();
  }
  hosts.clear();
  timings = DEFAULT_TIMINGS;
}

/** A shared server's entry in claude's config: this Tars's API, the token named by its variable, never written. */
export function sharedMcpEntry(apiUrl: string, name: string): { type: 'http'; url: string; headers: { Authorization: string } } {
  return { type: 'http', url: `${apiUrl}/api/mcp/${name}`, headers: { Authorization: 'Bearer ${CLAUDE_MGR_API_TOKEN}' } };
}

type Servers = Record<string, unknown>;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
type ConfigFiles = { claudeJson: string; mcpDir: string };
const DEFAULT_FILES = (): ConfigFiles => ({ claudeJson: path.join(os.homedir(), '.claude.json'), mcpDir: path.join(os.homedir(), '.claude') });

/** The role files claude agents are started with: mcp.json (made when missing), and a worker's own when there is one. */
function roleFiles(files: ConfigFiles): Array<{ file: string; worker: boolean; make: boolean }> {
  return [
    { file: path.join(files.mcpDir, 'mcp.json'), worker: false, make: true },
    { file: path.join(files.mcpDir, 'mcp-worker.json'), worker: true, make: false },
  ];
}

/** Tars's own per-agent copy of a shared server: a stdio entry running that server's bundle from Tars's resources. */
function tarsCopy(name: string, entry: unknown): boolean {
  const args = (entry as { args?: unknown } | undefined)?.args;
  const last = Array.isArray(args) ? args[args.length - 1] : undefined;
  return typeof last === 'string' && last.replace(/\\/g, '/').endsWith(`/${BUNDLE_DIR[name]}/dist/bundle.js`);
}

/**
 * The shared servers into the role files claude agents are started with (--mcp-config): ~/.claude/mcp.json, and
 * mcp-worker.json where there is one, without the orchestrator-only servers. Never into ~/.claude.json, the user
 * scope every claude session loads whatever its --mcp-config says (a worker would get x back, and the owner's own
 * sessions would warn of a missing variable: the Audit's M3 on #541), whose Tars copies of the shared servers go
 * instead. Nothing else in any file changes, a file that does not parse is left alone, an unchanged file is not
 * written.
 */
export function writeSharedMcpEntries(
  apiUrl: string,
  files: ConfigFiles = DEFAULT_FILES(),
  names: readonly string[] = SHARED_MCP_SERVERS,
): SharedJsonOutcome | 'unchanged' {
  let changed = false;
  let failed: SharedJsonOutcome | undefined;
  const note = (o: SharedJsonOutcome) => { if (o === 'written') changed = true; if (o === 'unreadable' || o === 'busy') failed ??= o; };
  for (const { file, worker, make } of roleFiles(files)) {
    if (!make && !fs.existsSync(file)) continue;
    note(updateSharedJsonSync<{ mcpServers?: Servers; [key: string]: unknown }>(file, current => {
      const cfg = current ?? {};
      const servers: Servers = cfg.mcpServers && typeof cfg.mcpServers === 'object' ? cfg.mcpServers : {};
      let here = false;
      for (const name of names) {
        if (worker && ORCHESTRATOR_ONLY_MCP.includes(name)) {
          if (name in servers) { delete servers[name]; here = true; }
          continue;
        }
        const entry = sharedMcpEntry(apiUrl, name);
        if (!same(servers[name], entry)) { servers[name] = entry; here = true; }
      }
      if (!here) return undefined;
      cfg.mcpServers = servers;
      return cfg;
    }));
  }
  if (fs.existsSync(files.claudeJson)) {
    note(updateSharedJsonSync<{ mcpServers?: Servers; [key: string]: unknown }>(files.claudeJson, current => {
      const servers = current?.mcpServers;
      if (!current || !servers || typeof servers !== 'object') return undefined;
      let here = false;
      for (const name of names) if (tarsCopy(name, servers[name])) { delete servers[name]; here = true; }
      return here ? current : undefined;
    }));
  }
  if (failed) return failed;
  return changed ? 'written' : 'unchanged';
}

/**
 * Claude's per-agent copy of a shared server that gave up, where its shared entry was (the Audit's L2 on #541): in
 * mcp.json, and in mcp-worker.json only for a server workers may have. Never through `claude mcp add -s user`, into
 * ~/.claude.json, which every claude session loads, workers and the owner's own included. An entry under that name
 * that is not Tars's (another program, another bundle) is left as it is.
 */
export function writeClaudeCopy(name: string, command: string, args: string[], files: ConfigFiles = DEFAULT_FILES()): void {
  for (const { file, worker, make } of roleFiles(files)) {
    if (worker && ORCHESTRATOR_ONLY_MCP.includes(name)) continue;
    if (!make && !fs.existsSync(file)) continue;
    updateSharedJsonSync<{ mcpServers?: Servers; [key: string]: unknown }>(file, current => {
      const cfg = current ?? {};
      const servers: Servers = cfg.mcpServers && typeof cfg.mcpServers === 'object' ? cfg.mcpServers : {};
      if (servers[name] && !tarsCopy(name, servers[name])) return undefined;
      const entry = { command, args };
      if (same(servers[name], entry)) return undefined;
      servers[name] = entry;
      cfg.mcpServers = servers;
      return cfg;
    });
  }
}

/**
 * A shared server that did not start, or gave up since: its HTTP entries come out of the role files (only Tars's own,
 * by their URL), so claude gets its per-agent copy back from the registration.
 */
export function dropSharedMcpEntries(names: readonly string[], files: ConfigFiles = DEFAULT_FILES()): void {
  for (const { file } of roleFiles(files)) {
    if (!fs.existsSync(file)) continue;
    updateSharedJsonSync<{ mcpServers?: Servers; [key: string]: unknown }>(file, current => {
      const servers = current?.mcpServers;
      if (!current || !servers || typeof servers !== 'object') return undefined;
      let here = false;
      for (const name of names) {
        const e = servers[name] as { type?: string; url?: string } | undefined;
        if (e?.type === 'http' && typeof e.url === 'string' && e.url.endsWith(`/api/mcp/${name}`)) { delete servers[name]; here = true; }
      }
      return here ? current : undefined;
    });
  }
}
