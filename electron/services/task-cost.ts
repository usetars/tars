import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { readGainedUsageLines, knownPricingFor, costOf, diff, add, type Counts, type Pricing, type UsageLine } from './transcript-usage';
import { transcriptPath, transcriptRoots } from '../utils/resume-session';
import { QWEN_PROVIDER_ID, qwenTranscriptPath } from './qwen-code';
import { ANTIGRAVITY_PROVIDER_ID, AGY_CONVERSATION_ID, agyPricing, agyTranscriptPath, agyUsageLine } from './antigravity';
import { codexPricing, codexRequests, codexUsageLine } from './codex-sessions';
import { codexHome, codexRolloutOf } from '../providers/codex-cli';
import { grokPricing, grokUsageLines, GROK_SESSION_ID } from './grok-usage';
import { grokHome } from '../providers/grok-home';
import type { TaskRecord, TurnTokens } from './task-ledger';
import type { UsageEntry } from './usage-ledger';

/**
 * What each task cost, read from the transcripts of the sessions it ran in and
 * priced as the Usage page prices them (transcript-usage.ts), when asked.
 *
 * A reply belongs to the task of its session that had started when it was
 * written, the latest one: the ledger opens a task at a turn, so between the
 * start of one and the start of the next, every reply of that session is the
 * first one's, the work it left in the background included. A reply from
 * before every task of its session (a resumed session copies the earlier
 * conversation in, with its old timestamps) belongs to none.
 *
 * A task none of whose sessions left a transcript is priced from what its
 * turns used, as the state mod reported each (task-ledger.ts, mods step 4),
 * its cache writes at the 5-minute rate, as a transcript line without the
 * split is: Claude Code's turn.complete does not say how they split, nor how
 * many web searches a turn made. Where the transcript is there it stays the
 * source, so the figures do not move. A task with neither is not counted, and
 * says so with a null: a CLI that writes none, an agent of another provider, a
 * task whose session was never heard of. Zero would read as free.
 */

export interface TaskTokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface TaskCost {
  /** Null: not counted. */
  costUSD: number | null;
  tokens: TaskTokens | null;
  /** Cost per model the replies came from: a model with no known price is not in it. */
  byModel: Record<string, number>;
  /** Tokens per model the replies came from, a model with no known price included. */
  tokensByModel: Record<string, TaskTokens>;
  /**
   * What priced it: its transcripts; its turns' usage; both, a session each
   * (`mixed`: one session's transcript is gone, the other's is there); the ACP
   * run's report; null when nothing did.
   */
  from: 'transcript' | 'turns' | 'mixed' | 'acp' | null;
  /** A session of it left neither a transcript nor its turns' usage: the figure is lower than it was. */
  partial: boolean;
}

interface TimedLine {
  key: string;
  model: string;
  at: number;
  counts: Counts;
}

const ZERO: Counts = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, write1h: 0, write5m: 0, searches: 0 };

/**
 * Each transcript read, and where its reading stopped: a session still being
 * written is read from there, as transcript-usage.ts reads since #377, and the
 * others not at all. Kept while some call asked for the file in the last ten
 * minutes, which sizes it to the sessions the page shows: a cap of 32 files,
 * under the 72 of one busy day, read the others whole again at every call.
 */
interface ReadFile { ino: number; offset: number; mtimeMs: number; size: number; lines: TimedLine[]; usedAt: number }
const fileCache = new Map<string, ReadFile>();
const KEEP_UNUSED_MS = 10 * 60_000;
/**
 * And all of it once no reader has asked for ten minutes: the prune at each
 * call ran only when the next call came, so the files of the page's last
 * figures (up to about 90 MB at 30 days) stayed in the main process after it
 * closed, until usage:tasks was asked again, which may be never (the Audit's
 * Low 1 on #410). Stopped while a reading runs, armed again when it ends;
 * unref'd, it never keeps Tars running.
 */
let dropTimer: ReturnType<typeof setTimeout> | undefined;

/** Forgets every transcript read, for a test that starts over. */
export function clearTaskCostCache(): void {
  clearTimeout(dropTimer);
  dropTimer = undefined;
  fileCache.clear();
}

export async function readTaskCosts(tasks: TaskRecord[], opts: { homeDir?: string } = {}): Promise<Map<string, TaskCost>> {
  clearTimeout(dropTimer);
  try {
    return await costsOf(tasks, opts);
  } finally {
    clearTimeout(dropTimer);
    dropTimer = setTimeout(clearTaskCostCache, KEEP_UNUSED_MS);
    dropTimer.unref();
  }
}

/** How one CLI's transcript line reads: Claude Code's by default (transcript-usage.ts), agy's its own. */
type LineOf = (line: string) => UsageLine | null;

async function timedLinesOf(file: string, now: number, lineOf?: LineOf): Promise<{ mtimeMs: number; lines: TimedLine[] } | null> {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return null;
  }
  const hit = fileCache.get(file);
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) {
    hit.usedAt = now;
    return hit;
  }
  // Grown, the same file: read from where it stopped. Anything else (shrunk,
  // replaced, rewritten to the same size with a new date) is read whole.
  const from = hit && hit.ino === stat.ino && stat.size > hit.size && hit.size >= hit.offset ? hit : { offset: 0, lines: [] as TimedLine[] };
  const gained = await readGainedUsageLines(file, from.offset, stat.size, lineOf);
  // Only a real read is remembered: a failure kept would be a file missing for good.
  if (!gained) return null;
  const added: TimedLine[] = [];
  for (const { key, model, timestamp, counts } of gained.usage) {
    const at = timestamp ? Date.parse(timestamp) : NaN;
    if (Number.isFinite(at)) added.push({ key, model, at, counts });
  }
  const lines = added.length ? [...from.lines, ...added] : from.lines;
  fileCache.set(file, { ino: stat.ino, offset: from.offset + gained.consumed, mtimeMs: stat.mtimeMs, size: stat.size, lines, usedAt: now });
  return { mtimeMs: stat.mtimeMs, lines };
}

/** codex's provider id: its tokens are in its rollout (codex-sessions.ts codexUsageLine). */
const CODEX_PROVIDER_ID = 'codex';
/** grok's provider id: its tokens are in its session usage file (grok-usage.ts grokUsageLines). */
const GROK_PROVIDER_ID = 'grok';

/**
 * grok's usage file, one JSON document rather than JSONL: $GROK_HOME/agent-host/sessions/<id>/usage.json (measured,
 * 2.0.21), or under $GROK_HOME/sessions/<folder>/<id>/ where resume-session.ts also looks. A session with no readable
 * turn is unknown, never 0.
 */
async function grokTimedLinesOf(file: string, sessionId: string): Promise<{ mtimeMs: number; lines: TimedLine[] } | null> {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return null;
  }
  let text: string;
  try {
    text = await fs.promises.readFile(file, 'utf8');
  } catch {
    return null;
  }
  const usage = grokUsageLines(text, sessionId);
  if (!usage || usage.length === 0) return null;
  const lines: TimedLine[] = [];
  for (const u of usage) {
    const at = u.timestamp ? Date.parse(u.timestamp) : NaN;
    if (Number.isFinite(at)) lines.push({ key: u.key, model: u.model, at, counts: u.counts });
  }
  return lines.length ? { mtimeMs: stat.mtimeMs, lines } : null;
}

/** The session's transcript and its subagents', under the first folder that holds it. */
function filesOfSession(task: TaskRecord, sessionId: string, homeDir: string, codexDir: string, grokDir: string): string[] {
  // codex's rollout, under $CODEX_HOME/sessions, by its session id alone (codex-cli.ts codexRolloutOf).
  if (task.provider === CODEX_PROVIDER_ID) {
    const file = codexRolloutOf(sessionId, codexDir);
    return file ? [file] : [];
  }
  // agy's, under ~/.gemini/antigravity-cli, by its conversation alone (services/antigravity.ts).
  if (task.provider === ANTIGRAVITY_PROVIDER_ID) {
    if (!AGY_CONVERSATION_ID.test(sessionId)) return [];
    const file = agyTranscriptPath(sessionId, homeDir);
    return fs.existsSync(file) ? [file] : [];
  }
  // Qwen Code's, under ~/.qwen (services/qwen-code.ts).
  if (task.provider === QWEN_PROVIDER_ID) {
    for (const root of transcriptRoots(task.worktreePath ?? undefined, task.projectPath ?? undefined)) {
      const file = qwenTranscriptPath(root, sessionId, homeDir);
      if (fs.existsSync(file)) return [file];
    }
    return [];
  }
  // grok's usage file, by its session id alone (grok-usage.ts).
  if (task.provider === GROK_PROVIDER_ID) {
    if (!GROK_SESSION_ID.test(sessionId)) return [];
    const direct = path.join(grokDir, 'agent-host', 'sessions', sessionId, 'usage.json');
    if (fs.existsSync(direct)) return [direct];
    try {
      for (const dir of fs.readdirSync(path.join(grokDir, 'sessions'))) {
        const file = path.join(grokDir, 'sessions', dir, sessionId, 'usage.json');
        if (fs.existsSync(file)) return [file];
      }
    } catch { /* none */ }
    return [];
  }
  for (const root of transcriptRoots(task.worktreePath ?? undefined, task.projectPath ?? undefined)) {
    const main = transcriptPath(root, sessionId, homeDir);
    if (!fs.existsSync(main)) continue;
    const files = [main];
    const subagents = path.join(path.dirname(main), sessionId, 'subagents');
    try {
      for (const name of fs.readdirSync(subagents)) {
        if (name.endsWith('.jsonl')) files.push(path.join(subagents, name));
      }
    } catch { /* none */ }
    return files;
  }
  return [];
}

/**
 * When a task's replies start, as its transcript's times can say it: agy writes `created_at` to the second, the
 * ledger to the millisecond, so an agy task starts at the second it began, or a reply written in that second would
 * read as older than its task and be counted in none (the rule terminal-answer.ts reads the answer by).
 */
function ownStart(task: TaskRecord): number {
  return task.provider === ANTIGRAVITY_PROVIDER_ID ? Math.floor(task.startedAt / 1000) * 1000 : task.startedAt;
}

async function costsOf(tasks: TaskRecord[], opts: { homeDir?: string }): Promise<Map<string, TaskCost>> {
  const homeDir = opts.homeDir ?? os.homedir();
  // codex's own folder: CODEX_HOME where it is set, as Tars hands it to the codex it starts; under a given home, its .codex.
  const codexDir = opts.homeDir ? path.join(opts.homeDir, '.codex') : codexHome();
  // grok's own folder: GROK_HOME where it is set, as Tars hands it to the grok it starts; under a given home, its .grok.
  const grokDir = opts.homeDir ? path.join(opts.homeDir, '.grok') : grokHome();
  const out = new Map<string, TaskCost>();

  // Each session's tasks, in the order they started.
  const sessions = new Map<string, TaskRecord[]>();
  /** The sessions whose transcript was read. */
  const foundSessions = new Set<string>();
  const files: Array<{ file: string; sessionId: string; lineOf?: LineOf; codex?: boolean; grok?: boolean }> = [];
  for (const task of tasks) {
    if (task.acp) {
      out.set(task.id, {
        costUSD: task.acp.costUSD,
        tokens: { input: task.acp.inputTokens, output: task.acp.outputTokens, cacheRead: task.acp.cachedReadTokens, cacheWrite: task.acp.cachedWriteTokens },
        byModel: task.acp.costUSD !== null && task.model ? { [task.model]: task.acp.costUSD } : {},
        tokensByModel: task.model ? { [task.model]: { input: task.acp.inputTokens, output: task.acp.outputTokens, cacheRead: task.acp.cachedReadTokens, cacheWrite: task.acp.cachedWriteTokens } } : {},
        from: 'acp',
        partial: false,
      });
      continue;
    }
    for (const sessionId of task.sessionIds) {
      let list = sessions.get(sessionId);
      if (!list) {
        list = [];
        sessions.set(sessionId, list);
        const codex = task.provider === CODEX_PROVIDER_ID;
        const grok = task.provider === GROK_PROVIDER_ID;
        const lineOf = task.provider === ANTIGRAVITY_PROVIDER_ID ? (line: string) => agyUsageLine(line, sessionId) : codex ? codexUsageLine : undefined;
        for (const file of filesOfSession(task, sessionId, homeDir, codexDir, grokDir)) files.push({ file, sessionId, lineOf, codex, grok });
      }
      list.push(task);
    }
  }
  for (const list of sessions.values()) list.sort((a, b) => a.startedAt - b.startedAt);

  const read: Array<{ sessionId: string; mtimeMs: number; lines: TimedLine[] }> = [];
  const now = Date.now();
  for (const { file, sessionId, lineOf, codex, grok } of files) {
    const parsed = grok ? await grokTimedLinesOf(file, sessionId) : await timedLinesOf(file, now, lineOf);
    if (!parsed) continue;
    // A rollout holds the session's running totals: its requests are what each total adds to the one before.
    read.push({ sessionId, mtimeMs: parsed.mtimeMs, lines: codex ? codexRequests(parsed.lines, `codex:${sessionId}`) : parsed.lines });
    foundSessions.add(sessionId);
  }
  for (const [file, kept] of fileCache) if (now - kept.usedAt > KEEP_UNUSED_MS) fileCache.delete(file);
  // Oldest first, as on the Usage page: a reply is its first writer's.
  read.sort((a, b) => a.mtimeMs - b.mtimeMs);

  // One reply is written as several lines whose usage grows, the last one
  // whole: each line tops up what its key has already given (transcript-usage.ts).
  const applied = new Map<string, { taskId: string; counts: Counts }>();
  /** What each task's replies used, per session, per model. */
  const perTask = new Map<string, Map<string, Map<string, Counts>>>();
  for (const { sessionId, lines } of read) {
    const owners = sessions.get(sessionId) ?? [];
    for (const line of lines) {
      const prior = applied.get(line.key);
      let taskId = prior?.taskId;
      if (!taskId) {
        let owner: TaskRecord | undefined;
        for (const task of owners) if (ownStart(task) <= line.at) owner = task;
        if (!owner) continue;
        taskId = owner.id;
      }
      const delta = diff(line.counts, prior?.counts ?? ZERO);
      applied.set(line.key, { taskId, counts: add(prior?.counts ?? ZERO, delta) });
      let bySession = perTask.get(taskId);
      if (!bySession) {
        bySession = new Map();
        perTask.set(taskId, bySession);
      }
      let models = bySession.get(sessionId);
      if (!models) {
        models = new Map();
        bySession.set(sessionId, models);
      }
      models.set(line.model, add(models.get(line.model) ?? ZERO, delta));
    }
  }

  const prices = new Map<string, Pricing | null>();
  // agy's replies at the catalogue's Google price, or none (services/antigravity.ts agyPricing); codex's and grok's at
  // the catalogue's price, or none (codex-sessions.ts codexPricing, grok-usage.ts grokPricing); every other's at the
  // catalogue's price or its Claude family's, and none for a model neither knows (transcript-usage.ts knownPricingFor):
  // never Sonnet's by default.
  const pricer = (task: TaskRecord): 'agy' | 'codex' | 'grok' | 'claude' =>
    task.provider === ANTIGRAVITY_PROVIDER_ID ? 'agy'
      : task.provider === CODEX_PROVIDER_ID ? 'codex'
        : task.provider === GROK_PROVIDER_ID ? 'grok' : 'claude';
  const priceKey = (task: TaskRecord, model: string) => `${pricer(task)}:${model}`;
  const turnCounts = (t: TurnTokens): Counts => ({ ...ZERO, input: t.input, output: t.output, cacheRead: t.cacheRead, cacheWrite: t.cacheWrite, write5m: t.cacheWrite });
  for (const task of tasks) {
    if (task.acp) continue;
    // Per session (the Audit's L1 on #333): its transcript where it is, its
    // turns where it is gone, and a session with neither makes the task partial.
    const counted = new Map<string, Counts>();
    const merge = (model: string, counts: Counts) => counted.set(model, add(counted.get(model) ?? ZERO, counts));
    let fromTranscript = false;
    let fromTurns = false;
    let missing = false;
    for (const sessionId of task.sessionIds) {
      if (foundSessions.has(sessionId)) {
        fromTranscript = true;
        for (const [model, counts] of perTask.get(task.id)?.get(sessionId) ?? []) merge(model, counts);
      } else if (task.usageBySession?.[sessionId]) {
        fromTurns = true;
        for (const [model, t] of Object.entries(task.usageBySession[sessionId])) merge(model, turnCounts(t));
      } else {
        missing = true;
      }
    }
    // No transcript at all: every turn recorded, those 1.9.3 wrote without
    // their session included. When every turn named its session, a session
    // with none is missing, as above (the Audit's gate of #343); with 1.9.3's
    // turns among them, which cannot be told apart, as 1.9.3 read it: whole.
    // With some transcript there, a turn with no session cannot be told from
    // the other session's, and is not taken: the session that lost its
    // transcript reads missing.
    if (!fromTranscript && task.usageByModel) {
      counted.clear();
      fromTurns = true;
      if ((task.usageTurns ?? 0) > (task.sessionedTurns ?? 0)) missing = false;
      for (const [model, t] of Object.entries(task.usageByModel)) merge(model, turnCounts(t));
    }
    // A model entry with every counter at zero contributed nothing: never publish it as a zero row.
    for (const [model, counts] of counted) {
      if (counts.input + counts.output + counts.cacheRead + counts.cacheWrite === 0) counted.delete(model);
    }
    // No transcript at all, or no counted token of its own (a grok fork before its first turn ends, a file whose turns
    // are all inherited, or a model entry with every counter at zero): unknown, never 0.
    const totalCounted = Array.from(counted.values()).reduce((sum, c) => sum + c.input + c.output + c.cacheRead + c.cacheWrite, 0);
    if ((!fromTranscript && !fromTurns) || totalCounted === 0) {
      out.set(task.id, { costUSD: null, tokens: null, byModel: {}, tokensByModel: {}, from: null, partial: false });
      continue;
    }
    const tokens: TaskTokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const byModel: Record<string, number> = {};
    const tokensByModel: Record<string, TaskTokens> = {};
    let costUSD: number | null = 0;
    for (const [model, counts] of counted) {
      const key = priceKey(task, model);
      let price = prices.get(key);
      if (price === undefined) {
        const by = pricer(task);
        price = by === 'agy' ? agyPricing(model)
          : by === 'codex' ? codexPricing(model)
            : by === 'grok' ? grokPricing(model) : knownPricingFor(model);
        prices.set(key, price);
      }
      // A model with no known price: its tokens are counted, the task's cost is not known.
      if (price === null) costUSD = null;
      else {
        const cost = costOf(price, counts);
        byModel[model] = cost;
        if (costUSD !== null) costUSD += cost;
      }
      tokens.input += counts.input;
      tokens.output += counts.output;
      tokens.cacheRead += counts.cacheRead;
      tokens.cacheWrite += counts.cacheWrite;
      tokensByModel[model] = { input: counts.input, output: counts.output, cacheRead: counts.cacheRead, cacheWrite: counts.cacheWrite };
    }
    const from = fromTranscript && fromTurns ? 'mixed' : fromTranscript ? 'transcript' : 'turns';
    out.set(task.id, { costUSD, tokens, byModel, tokensByModel, from, partial: missing });
  }
  return out;
}

/**
 * The CLIs whose terminal tasks are in no Claude Code transcript and no ledger line: codex, Qwen Code, the
 * Antigravity CLI and grok write their own. A claude task, or an API-key provider's (the claude binary), is in Claude
 * Code's transcripts, which the Usage page reads; an ACP run is in the ledger.
 */
const OWN_TRANSCRIPT_PROVIDERS = new Set<string>([CODEX_PROVIDER_ID, QWEN_PROVIDER_ID, ANTIGRAVITY_PROVIDER_ID, GROK_PROVIDER_ID]);

/** The terminal tasks of those CLIs: the only ones terminalTaskUsage counts, so the only ones worth pricing for it. */
export function ownTranscriptTasks(tasks: TaskRecord[]): TaskRecord[] {
  return tasks.filter((task) => !task.acp && !!task.provider && OWN_TRANSCRIPT_PROVIDERS.has(task.provider));
}

/**
 * The tasks of those CLIs' terminals as ledger entries, one per task and model, at the task's start, for the Usage
 * page's totals (usage-ledger.ts usageByProvider, BAC-906 line 9): their tokens, and their cost where its price is
 * known. A model with no known price carries no cost, so its row says its cost is unknown (costKnown), never $0. A task
 * whose tokens are not known is in none.
 */
export function terminalTaskUsage(tasks: TaskRecord[], costs: Map<string, TaskCost>): UsageEntry[] {
  const out: UsageEntry[] = [];
  for (const task of ownTranscriptTasks(tasks)) {
    const provider = task.provider;
    const cost = costs.get(task.id);
    if (!provider) continue;
    if (!cost?.tokens) continue;
    for (const [model, t] of Object.entries(cost.tokensByModel)) {
      if (t.input + t.output + t.cacheRead + t.cacheWrite === 0) continue;
      const priced = Object.prototype.hasOwnProperty.call(cost.byModel, model);
      out.push({
        ts: new Date(task.startedAt).toISOString(), agentId: task.agentId, provider,
        ...(model ? { model } : {}),
        inputTokens: t.input, outputTokens: t.output, cachedReadTokens: t.cacheRead, cachedWriteTokens: t.cacheWrite,
        ...(priced ? { costUSD: cost.byModel[model] } : {}),
        transport: 'pty',
      });
    }
  }
  return out;
}

export interface TaskQuery {
  /** An exact start, ms since the epoch: the tasks started from it. Before `sinceDays` when both are given. */
  since?: number;
  sinceDays?: number;
  projectPath?: string;
  agentId?: string;
}

export interface TaskView extends TaskRecord, TaskCost {
  /** Its own cost and that of every task handed on from it, down the line. */
  totalCostUSD: number;
  /** The total leaves out a task not counted, or one counted only in part (partial). */
  totalPartial: boolean;
  /** Null while it runs. */
  durationMs: number | null;
}

export interface TaskAverage {
  tasks: number;
  /** Of those, the ones whose cost is known. */
  counted: number;
  /** Mean over the counted ones; null when none is. */
  costUSD: number | null;
  /** Mean over the ended ones; null when none has. */
  durationMs: number | null;
}

export interface TaskReport {
  /** Newest first. */
  tasks: TaskView[];
  averages: { byAgent: Record<string, TaskAverage>; byModel: Record<string, TaskAverage> };
  /** Tasks in the report whose cost is not known. */
  notCounted: number;
}

/** The tasks a query asks for: the period, the project, the agent. */
export function selectTasks(tasks: TaskRecord[], query: TaskQuery, now: number): TaskRecord[] {
  const since = typeof query.since === 'number' && Number.isFinite(query.since) ? query.since
    : typeof query.sinceDays === 'number' && query.sinceDays > 0 ? now - query.sinceDays * 86_400_000 : -Infinity;
  return tasks.filter((t) => t.startedAt >= since
    && (!query.projectPath || t.projectPath === query.projectPath)
    && (!query.agentId || t.agentId === query.agentId));
}

/** The selected tasks and every task handed on from them, which their totals need priced. */
export function withDescendants(selected: TaskRecord[], all: TaskRecord[]): TaskRecord[] {
  const ids = new Set(selected.map((t) => t.id));
  let grew = true;
  while (grew) {
    grew = false;
    for (const t of all) {
      if (t.parentTaskId && ids.has(t.parentTaskId) && !ids.has(t.id)) {
        ids.add(t.id);
        grew = true;
      }
    }
  }
  return all.filter((t) => ids.has(t.id));
}

export function taskReport(tasks: TaskRecord[], costs: Map<string, TaskCost>, query: TaskQuery, now: number): TaskReport {
  const children = new Map<string, TaskRecord[]>();
  for (const t of tasks) {
    if (!t.parentTaskId) continue;
    const list = children.get(t.parentTaskId) ?? [];
    list.push(t);
    children.set(t.parentTaskId, list);
  }
  const totalOf = (id: string, seen: Set<string>): { cost: number; partial: boolean } => {
    seen.add(id);
    const own = costs.get(id)?.costUSD ?? null;
    let cost = own ?? 0;
    let partial = own === null || costs.get(id)?.partial === true;
    for (const child of children.get(id) ?? []) {
      if (seen.has(child.id)) continue;
      const sub = totalOf(child.id, seen);
      cost += sub.cost;
      partial ||= sub.partial;
    }
    return { cost, partial };
  };

  const views: TaskView[] = selectTasks(tasks, query, now)
    .sort((a, b) => b.startedAt - a.startedAt)
    .map((t) => {
      const cost: TaskCost = costs.get(t.id) ?? { costUSD: null, tokens: null, byModel: {}, tokensByModel: {}, from: null, partial: false };
      const total = totalOf(t.id, new Set());
      return {
        ...t,
        ...cost,
        totalCostUSD: total.cost,
        totalPartial: total.partial,
        durationMs: t.endedAt !== null ? t.endedAt - t.startedAt : null,
      };
    });

  type Sum = { tasks: number; counted: number; cost: number; ended: number; duration: number };
  const tally = (sums: Map<string, Sum>, bucket: string, v: TaskView) => {
    const s = sums.get(bucket) ?? { tasks: 0, counted: 0, cost: 0, ended: 0, duration: 0 };
    s.tasks += 1;
    if (v.costUSD !== null) { s.counted += 1; s.cost += v.costUSD; }
    if (v.durationMs !== null) { s.ended += 1; s.duration += v.durationMs; }
    sums.set(bucket, s);
  };
  const agentSums = new Map<string, Sum>();
  const modelSums = new Map<string, Sum>();
  for (const v of views) {
    tally(agentSums, v.agentId, v);
    // The model that did most of the work, as the replies name it (by cost, else
    // by tokens where no price is known); the one the agent was launched on when
    // no reply was counted.
    const volume = (t: TaskTokens) => t.input + t.output + t.cacheRead + t.cacheWrite;
    const dominant = Object.entries(v.byModel).sort((a, b) => b[1] - a[1])[0]?.[0]
      ?? Object.entries(v.tokensByModel).filter(([m]) => m).sort((a, b) => volume(b[1]) - volume(a[1]))[0]?.[0];
    tally(modelSums, dominant ?? v.model ?? v.provider ?? 'unknown', v);
  }
  const averagesOf = (sums: Map<string, Sum>): Record<string, TaskAverage> => {
    const out: Record<string, TaskAverage> = Object.create(null);
    for (const [name, s] of sums) {
      out[name] = {
        tasks: s.tasks,
        counted: s.counted,
        costUSD: s.counted ? s.cost / s.counted : null,
        durationMs: s.ended ? s.duration / s.ended : null,
      };
    }
    return out;
  };

  return { tasks: views, averages: { byAgent: averagesOf(agentSums), byModel: averagesOf(modelSums) }, notCounted: views.filter((v) => v.costUSD === null).length };
}
