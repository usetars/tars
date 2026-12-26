import * as fs from 'fs';
import * as os from 'os';
import { privatePath } from '../constants';
import { processExists } from '../platform/process-exists';
import { processStartOf } from '../platform/process-start';
import { writeSecretFileSync } from '../utils/secret-file';

/**
 * Whether the last run of Tars ended abruptly, and who was working when it did
 * (RD-REDEMARRAGE.md, 2.2; approved by JeanBrasse on 2026-10-05).
 *
 * agents.json cannot say: a launch reads every agent in it at rest, and a crash
 * leaves it as the last save had it. So a run marks its start here, keeps the state of
 * the agents that work as it changes, and marks a clean end at the quit. A
 * record still open at the next launch is a run that ended abruptly: a crash,
 * a kill, a power cut or a reboot that did not quit Tars.
 *
 * In ~/.tars-private (0600), which no agent is handed: in ~/.tars, a record
 * any agent wrote made Tars start, at the next launch, whatever agents it
 * named, at-rest ones of any project included (the Audit's gate of #310).
 *
 * An open record is also what a Tars that still runs leaves: macOS and Linux
 * hold no single-instance lock (core/desktop-lifecycle.ts), so a second Tars
 * can start on the same home (the Audit's M1 on #418). The record's run
 * ended unless the process under its pid is the one that wrote it: alive,
 * started when the record says (a crashed Tars's pid can be taken by any
 * process of the user, the Audit's Low on that fix), and the machine not
 * rebooted since. Otherwise this is the second Tars: it reads no previous run,
 * so it reports no abrupt end and resumes nobody, and it leaves the record to
 * the first. win32 holds the single-instance lock: a second Tars ends before
 * it gets here, so a live pid there is always a reused one.
 *
 * Safe start (BAC-1057): a quit calls endRun(), an update's too, so cleanExit is
 * true; a reboot since the last write is told by the machine's boot
 * time (bootedAt) being later than lastWriteAt, whoever holds the old pid. Three
 * unclean runs in a row shorter than two minutes put the next launch in safe
 * mode. The heavy startup steps under way are kept in `steps`, each until its
 * own end, since they overlap (the traces sweep runs on while the kanban
 * migration starts and ends); the launch after one that died in some is told of
 * them all by diedInSteps, and skips them. skippedSteps names what the current
 * launch skipped.
 */

export const RUN_STATE_FILE = privatePath('run-state.json');

export interface WorkingRecord {
  agentId: string;
  status: 'running' | 'waiting';
  waitingReason?: string;
  sessionId?: string;
  task?: string;
  turnStartedAt?: string;
}

export interface PreviousRun {
  /** Epoch ms. */
  startedAt: number;
  /** The last moment it was heard of: where it stopped, as near as can be told. */
  lastWriteAt: number;
  working: WorkingRecord[];
  /** It resumed agents and stopped again within two minutes: not a reason to resume them again. */
  resumedAndCrashedAgain: boolean;
  /** The version of Tars that ran, `2.0.2`; null for a record written before 2.0.3. */
  version: string | null;
  /** The heavy startup steps that were under way when the last run died; none when none was, or when it did not crash. */
  diedInSteps: string[];
  /** This launch skips every heavy startup step: three short crashes in a row. */
  safeMode: boolean;
  /** Short unclean runs in a row, up to the last one. */
  shortCrashes: number;
  /** The machine booted after the last run's last write: that run did not crash. */
  rebooted: boolean;
}

interface RunRecord {
  version: 1;
  /** The app's version, for the report of an abrupt end (services/health/abrupt-end.ts). */
  appVersion?: string;
  pid: number;
  /** When that pid's process started, as the OS says it: what tells it from a process that took its pid. */
  processStart?: string;
  startedAt: number;
  lastWriteAt: number;
  cleanExit: boolean;
  resumed: string[];
  working: WorkingRecord[];
  /** Short unclean runs in a row before this one. */
  shortCrashes: number;
  /** The heavy startup steps are skipped for this launch. */
  safeMode: boolean;
  /** The heavy startup steps under way, each taken off when it ends. */
  steps: string[];
  /** The heavy startup steps skipped by this launch. */
  skippedSteps: string[];
  /** Why Tars was quit, when an update quit it: for the version it installs, this one reads it nowhere. */
  endedFor?: 'update';
}

interface Options {
  file?: string;
  now?: () => number;
  pid?: number;
  /** The app's version, recorded with the run. */
  appVersion?: string;
  /** Whether a process of this user runs under a pid (platform/process-exists.ts). */
  isAlive?: (pid: number) => boolean;
  /** When the machine last booted, epoch ms. */
  bootedAt?: number;
  /** When the process under a pid started (platform/process-start.ts). */
  startOf?: (pid: number) => string | null;
  platform?: NodeJS.Platform;
}

/** Within this long of its start, a run that resumed agents and stopped is a loop, not a crash to recover from. */
const RESUME_LOOP_MS = 120_000;
/** A run that ended within this long of its start is a short crash when it did not quit cleanly. */
const SHORT_CRASH_MS = 120_000;
/** This many short crashes in a row put the next launch in safe mode. */
const SAFE_MODE_AFTER = 3;
/** An update that has not quit Tars this long after it began to did not go through: a later quit is the person's own. */
const UPDATE_QUIT_MS = 60_000;
const STEP_MAX = 64;
const STEPS_MAX = 20;
const TASK_MAX = 200;

/** Working, for a restart: in a turn, or stopped mid-turn at a permission prompt or a question. */
export function isWorking(agent: { status: string; waitingReason?: string }): boolean {
  if (agent.status === 'running') return true;
  return agent.status === 'waiting' && agent.waitingReason !== 'idle';
}

let current: RunRecord | null = null;
/** When an update began to quit Tars, epoch ms. */
let updateQuitAt: number | null = null;
/** The quit has begun: who was at work is settled. */
let frozen = false;

function write(opts: Options): void {
  if (!current) return;
  current.lastWriteAt = (opts.now ?? Date.now)();
  try {
    writeSecretFileSync(opts.file ?? RUN_STATE_FILE, JSON.stringify(current));
  } catch (err) {
    console.warn('[run-state] could not write the run record:', (err as Error).message);
  }
}

/** The step names of a record, as they may be read back: strings of a sane length, not too many. */
function stepsIn(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((s): s is string => typeof s === 'string' && s.length > 0 && s.length <= STEP_MAX).slice(0, STEPS_MAX) : [];
}

function read(file: string): RunRecord | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as Partial<RunRecord> | null;
    if (!parsed || parsed.version !== 1 || typeof parsed.startedAt !== 'number' || typeof parsed.lastWriteAt !== 'number') return null;
    return {
      version: 1,
      ...(typeof parsed.appVersion === 'string' && /^\d{1,3}\.\d{1,3}\.\d{1,4}(?:-[0-9A-Za-z.]{1,20})?$/.test(parsed.appVersion) ? { appVersion: parsed.appVersion } : {}),
      pid: Number(parsed.pid) || 0,
      ...(typeof parsed.processStart === 'string' && parsed.processStart.length <= 64 ? { processStart: parsed.processStart } : {}),
      startedAt: parsed.startedAt,
      lastWriteAt: parsed.lastWriteAt,
      cleanExit: parsed.cleanExit === true,
      resumed: Array.isArray(parsed.resumed) ? parsed.resumed.filter((id): id is string => typeof id === 'string') : [],
      working: Array.isArray(parsed.working)
        ? parsed.working.filter((w): w is WorkingRecord => !!w && typeof w.agentId === 'string' && (w.status === 'running' || w.status === 'waiting'))
        : [],
      shortCrashes: Number.isInteger(parsed.shortCrashes) && parsed.shortCrashes! >= 0 && parsed.shortCrashes! <= 1000 ? parsed.shortCrashes! : 0,
      safeMode: parsed.safeMode === true,
      steps: stepsIn(parsed.steps),
      skippedSteps: stepsIn(parsed.skippedSteps),
    };
  } catch {
    return null;
  }
}

/** Whether the run of an open record is still going: its Tars runs, here, now. */
function stillRuns(previous: RunRecord, opts: Options, now: number): boolean {
  const own = opts.pid ?? process.pid;
  if (previous.pid <= 0 || previous.pid === own || !previous.processStart) return false;
  if ((opts.platform ?? process.platform) === 'win32') return false;
  const bootedAt = opts.bootedAt ?? now - os.uptime() * 1000;
  if (bootedAt > previous.lastWriteAt) return false;
  if (!(opts.isAlive ?? processExists)(previous.pid)) return false;
  const start = (opts.startOf ?? processStartOf)(previous.pid);
  if (start === null) {
    console.warn(`[run-state] pid ${previous.pid} is alive and when it started could not be read: taken for another Tars`);
    return true;
  }
  return start === previous.processStart;
}

/**
 * Reads how the last run ended, then opens this one. Null when it ended
 * cleanly, when there was none, or when its record cannot be read: only a
 * record that is known to be open means a crash. Null too when its Tars still
 * runs: then this run keeps no record (see above).
 */
export function beginRun(opts: Options = {}): PreviousRun | null {
  const file = opts.file ?? RUN_STATE_FILE;
  const now = (opts.now ?? Date.now)();
  const previous = read(file);
  if (previous && !previous.cleanExit && stillRuns(previous, opts, now)) {
    console.warn(`[run-state] another Tars (pid ${previous.pid}) runs on this home: no abrupt end read, nothing resumed, its record left to it`);
    current = null;
    return null;
  }
  const bootedAt = opts.bootedAt ?? now - os.uptime() * 1000;
  const rebooted = !!previous && bootedAt > previous.lastWriteAt;
  const crashed = !!previous && !previous.cleanExit && !rebooted;
  const shortCrash = crashed && previous!.lastWriteAt - previous!.startedAt < SHORT_CRASH_MS;
  const shortCrashes = shortCrash ? Math.min(1000, previous!.shortCrashes + 1) : 0;
  const safeMode = shortCrashes >= SAFE_MODE_AFTER;
  const diedInSteps = crashed ? previous!.steps : [];
  current = {
    version: 1, ...(opts.appVersion ? { appVersion: opts.appVersion } : {}),
    pid: opts.pid ?? process.pid, startedAt: now, lastWriteAt: now, cleanExit: false, resumed: [], working: [],
    shortCrashes, safeMode, steps: [], skippedSteps: [],
  };
  const ownStart = (opts.startOf ?? processStartOf)(current.pid);
  if (ownStart) current.processStart = ownStart;
  write(opts);
  if (!previous || previous.cleanExit) return null;
  return {
    startedAt: previous.startedAt,
    lastWriteAt: previous.lastWriteAt,
    working: previous.working,
    resumedAndCrashedAgain: previous.resumed.length > 0 && previous.lastWriteAt - previous.startedAt < RESUME_LOOP_MS,
    version: previous.appVersion ?? null,
    diedInSteps,
    safeMode,
    shortCrashes,
    rebooted,
  };
}

/** The agents as they are now: only the working ones are kept. */
export function recordRun(
  agents: Iterable<{ id: string; status: string; waitingReason?: string; currentSessionId?: string; currentTask?: string; lastTurnStartedAt?: string }>,
  opts: Options = {},
): void {
  if (!current || frozen) return;
  current.working = [...agents].filter(isWorking).map((a) => ({
    agentId: a.id,
    status: a.status as 'running' | 'waiting',
    ...(a.waitingReason ? { waitingReason: a.waitingReason } : {}),
    ...(a.currentSessionId ? { sessionId: a.currentSessionId } : {}),
    ...(a.currentTask ? { task: Array.from(a.currentTask).slice(0, TASK_MAX).join('') } : {}),
    ...(a.lastTurnStartedAt ? { turnStartedAt: a.lastTurnStartedAt } : {}),
  }));
  write(opts);
}

/** An update begins to quit Tars. */
export function noteQuitForUpdate(opts: Options = {}): void {
  updateQuitAt = (opts.now ?? Date.now)();
}

/** At the start: Tars is told when an update quits it. A system where it cannot be is said, and Tars starts all the same. */
export function followUpdateQuit(subscribe: (quits: () => void) => void): void {
  try {
    subscribe(() => noteQuitForUpdate());
  } catch (err) {
    console.error('[run-state] an update that quits Tars cannot be followed here: this run will not know why it closes:', err);
  }
}

/** The quit begins: who is at work is written before any terminal ends, with why Tars quits when an update quits it. */
export function freezeRun(agents: Parameters<typeof recordRun>[0], opts: Options = {}): void {
  if (!current || frozen) return;
  if (updateQuitAt !== null && (opts.now ?? Date.now)() - updateQuitAt < UPDATE_QUIT_MS) current.endedFor = 'update';
  recordRun(agents, opts);
  frozen = true;
}

/** The agents this run resumed after a crash. */
export function recordResumed(ids: string[], opts: Options = {}): void {
  if (!current) return;
  current.resumed = [...new Set([...current.resumed, ...ids])];
  write(opts);
}

/** A clean end: the next launch resumes nobody. */
export function endRun(opts: Options = {}): void {
  if (!current) return;
  current.cleanExit = true;
  write(opts);
}

/** A launch that stayed open long enough: it leaves safe mode and its crash streak. */
export function recordHeld(opts: Options = {}): void {
  if (!current) return;
  current.shortCrashes = 0;
  current.safeMode = false;
  write(opts);
}

/** A heavy startup step begins: on the record until its own end (endStep), whatever begins or ends meanwhile. */
export function noteStep(step: string, opts: Options = {}): void {
  if (!current) return;
  if (step.length === 0 || step.length > STEP_MAX || current.steps.includes(step) || current.steps.length >= STEPS_MAX) return;
  current.steps.push(step);
  write(opts);
}

/** That step has ended, done or failed. */
export function endStep(step: string, opts: Options = {}): void {
  if (!current || !current.steps.includes(step)) return;
  current.steps = current.steps.filter(s => s !== step);
  write(opts);
}

/** Records a heavy startup step this launch skipped. */
export function noteSkipped(step: string, opts: Options = {}): void {
  if (!current) return;
  if (step.length === 0 || step.length > STEP_MAX || current.skippedSteps.includes(step) || current.skippedSteps.length >= STEPS_MAX) return;
  current.skippedSteps.push(step);
  write(opts);
}

/** Each heavy startup step in the user's words: what Tars was doing when it stopped, and what is off. */
const STEP_WORDS: Record<string, { was: string; off: string }> = {
  'run-token-sweep': { was: 'removed leftover task files', off: 'removing leftover task files' },
  'traces-sweep': { was: 'cleaned up old traces', off: 'cleaning up old traces' },
  'kanban-migrate': { was: 'moved old kanban tasks to Hermes', off: 'moving old kanban tasks to Hermes' },
  'claude-stats': { was: 'counted Claude usage in advance', off: 'counting Claude usage in advance' },
};

/**
 * What the user is told of the steps this launch skipped: what is off, and until when; null when it skipped none.
 * "Until you quit Tars and open it again" holds in both cases: a quit ends safe mode, whatever the run's length.
 */
export function startNotice(start: { safeMode: boolean; shortCrashes: number; skipped: string[] }): { title: string; body: string } | null {
  if (!start.skipped.length) return null;
  const words = (form: 'was' | 'off') => start.skipped.map(s => STEP_WORDS[s]?.[form] ?? s).join(', ');
  const traces = start.skipped.includes('traces-sweep') ? ' Recording is not affected.' : '';
  if (start.safeMode) {
    return {
      title: 'Tars: safe mode',
      body: `Tars stopped ${start.shortCrashes} times in a row just after starting. Off until you quit Tars and open it again: ${words('off')}.${traces}`,
    };
  }
  return {
    title: 'Tars: startup step skipped',
    body: `Tars stopped while it ${words('was')}. That is off until you quit Tars and open it again.${traces}`,
  };
}
