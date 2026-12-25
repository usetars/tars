import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { clearTaskCostCache, readTaskCosts, taskReport, type TaskCost } from '../../../electron/services/task-cost';
import { codexRolloutOf } from '../../../electron/providers/codex-cli';
import type { TaskRecord } from '../../../electron/services/task-ledger';
import { HOLD_MAX_MS, longestHold, steadyHold } from '../../setup/longest-hold';

/**
 * Pricing the tasks (usage:tasks, usage:by-provider) leaves the main process to the rest of Tars: it never keeps the
 * event loop longer than HOLD_MAX_MS at a time, whatever the months of work behind it (BAC-1241).
 *
 * How it fails, written before the code:
 * 1. The transcripts of every session are looked for in one go: with many sessions whose codex rollout is gone, each
 *    lists every day codex ever worked, and the loop waits for all of them.
 * 2. The replies of a long session shared by many tasks are filed under their tasks in one go.
 * 3. The total of each task adds up again everything handed on from it: with a long line of tasks handed on, the time
 *    grows with the square of its length.
 * 4. Listing each day once for all the sessions finds another file than looking for one session alone, or finds one
 *    for a session that has none.
 * 5. A total kept for the tasks above it changes a figure: a task counted twice, a partial total said to be whole, or
 *    two tasks that name each other as parent never ending, or adding up differently.
 * 6. The measure itself sees nothing: work that keeps the loop must read as long as it is.
 */

const T0 = Date.UTC(2026, 9, 13, 8, 0, 0);
let home: string;

function task(id: string, over: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id, agentId: 'worker-1', projectPath: '/work/tars', worktreePath: null, provider: 'claude', model: null,
    accountId: null, source: 'tars', requesterAgentId: null, parentTaskId: null, text: 'build it',
    startedAt: T0, endedAt: null, lastAt: T0 + 60_000, outcome: null, turns: 1, sessionIds: [],
    ...over,
  } as TaskRecord;
}

/** A codex session id whose time (version 7) is `at`. */
function codexId(at: number, n: number): string {
  const hex = at.toString(16).padStart(12, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8)}-7000-8000-${n.toString(16).padStart(12, '0')}`;
}

function rollout(day: Date, id: string, tokens: number): string {
  const dir = path.join(home, '.codex', 'sessions', String(day.getUTCFullYear()), String(day.getUTCMonth() + 1).padStart(2, '0'), String(day.getUTCDate()).padStart(2, '0'));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `rollout-2026-01-01T00-00-00-${id}.jsonl`);
  const at = new Date(T0 + 1_000).toISOString();
  fs.writeFileSync(file, [
    JSON.stringify({ timestamp: at, type: 'turn_context', payload: { model: 'gpt-unpriced' } }),
    JSON.stringify({ timestamp: at, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: tokens, output_tokens: 0 } } } }),
  ].join('\n') + '\n');
  return file;
}

const cost = (costUSD: number | null, partial = false): TaskCost => ({ costUSD, tokens: null, byModel: {}, tokensByModel: {}, from: null, partial });

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'task-cost-hold-'));
  clearTaskCostCache();
});
afterEach(() => {
  clearTaskCostCache();
  fs.rmSync(home, { recursive: true, force: true });
});

describe('pricing the tasks leaves the main process to the rest of Tars', () => {
  it('the measure reads work that keeps the loop as long as it is', async () => {
    const hold = await longestHold(() => { const end = performance.now() + 300; while (performance.now() < end) { /* keeps the loop */ } });
    expect(hold).toBeGreaterThanOrEqual(299);
  });

  it('with 400 codex sessions whose rollout is gone, after 240 days of work', async () => {
    for (let d = 1; d <= 240; d++) rollout(new Date(T0 - d * 86_400_000), codexId(T0 - d * 86_400_000, d), 10);
    const tasks = Array.from({ length: 400 }, (_, i) => task(`t${i}`, { provider: 'codex', sessionIds: [codexId(T0, 100_000 + i)] }));
    expect(await steadyHold(clearTaskCostCache, () => readTaskCosts(tasks, { homeDir: home }))).toBeLessThan(HOLD_MAX_MS);
  }, 120_000);

  it('with 120,000 replies in a session 2,000 tasks shared', async () => {
    const dir = path.join(home, '.claude', 'projects', '-work-tars');
    fs.mkdirSync(dir, { recursive: true });
    const lines: string[] = [];
    for (let i = 0; i < 120_000; i++) {
      lines.push(JSON.stringify({ type: 'assistant', requestId: `r${i}`, timestamp: new Date(T0 + i * 10).toISOString(), message: { id: `m${i}`, model: 'claude-opus-5', usage: { input_tokens: 1, output_tokens: 0 } } }));
    }
    fs.writeFileSync(path.join(dir, 'shared-session.jsonl'), lines.join('\n') + '\n');
    const tasks = Array.from({ length: 2000 }, (_, i) => task(`t${i}`, { startedAt: T0 + i * 600, sessionIds: ['shared-session'] }));
    let costs = new Map<string, TaskCost>();
    expect(await steadyHold(clearTaskCostCache, async () => { costs = await readTaskCosts(tasks, { homeDir: home }); })).toBeLessThan(HOLD_MAX_MS);
    // Each task has the 60 replies written between its start and the next one's.
    expect(tasks.every((t) => costs.get(t.id)?.tokens?.input === 60)).toBe(true);
  }, 120_000);

  it('with 4,000 tasks each handed on from the one before', async () => {
    const tasks = Array.from({ length: 4000 }, (_, i) => task(`t${i}`, { startedAt: T0 + i, parentTaskId: i ? `t${i - 1}` : null }));
    const costs = new Map(tasks.map((t) => [t.id, cost(1)]));
    let first = 0;
    expect(await steadyHold(() => undefined, () => { first = taskReport(tasks, costs, {}, T0).tasks.at(-1)!.totalCostUSD; })).toBeLessThan(HOLD_MAX_MS);
    expect(first).toBe(4000);
  }, 120_000);
});

describe('the figures are those of each task read alone', () => {
  it('a rollout is found under its own day, under another day, or not at all', async () => {
    const own = codexId(T0, 1);
    const elsewhere = codexId(T0, 2);
    const gone = codexId(T0, 3);
    rollout(new Date(T0), own, 11);
    // Under a day its id does not name.
    rollout(new Date(T0 - 90 * 86_400_000), elsewhere, 22);
    const tasks = [gone, own, elsewhere].map((id) => task(id, { provider: 'codex', sessionIds: [id] }));
    const costs = await readTaskCosts(tasks, { homeDir: home });
    expect(tasks.map((t) => costs.get(t.id)?.tokens?.input ?? null)).toEqual([null, 11, 22]);
    expect(codexRolloutOf(gone, path.join(home, '.codex'))).toBeUndefined();
  });

  it('a rollout written after a reading is found by the next one', async () => {
    const id = codexId(T0, 4);
    const tasks = [task('t', { provider: 'codex', sessionIds: [id] })];
    fs.mkdirSync(path.join(home, '.codex', 'sessions'), { recursive: true });
    expect((await readTaskCosts(tasks, { homeDir: home })).get('t')?.tokens).toBeNull();
    rollout(new Date(T0), id, 33);
    expect((await readTaskCosts(tasks, { homeDir: home })).get('t')?.tokens?.input).toBe(33);
  });

  it('a total is its own cost and that of all handed on from it, and is partial when one of them is', () => {
    const tasks = [
      task('root', { startedAt: T0 }), task('a', { startedAt: T0 + 1, parentTaskId: 'root' }), task('b', { startedAt: T0 + 2, parentTaskId: 'root' }),
      task('a1', { startedAt: T0 + 3, parentTaskId: 'a' }), task('b1', { startedAt: T0 + 4, parentTaskId: 'b' }),
    ];
    const costs = new Map([['root', cost(1)], ['a', cost(2)], ['b', cost(4)], ['a1', cost(8)], ['b1', cost(null)]]);
    const totals = Object.fromEntries(taskReport(tasks, costs, {}, T0).tasks.map((t) => [t.id, [t.totalCostUSD, t.totalPartial]]));
    expect(totals).toEqual({ root: [15, true], a: [10, false], b: [4, true], a1: [8, false], b1: [0, true] });
  });

  it('two tasks that name each other as parent each total both, and what hangs from them', () => {
    const tasks = [
      task('x', { startedAt: T0, parentTaskId: 'y' }), task('y', { startedAt: T0 + 1, parentTaskId: 'x' }), task('z', { startedAt: T0 + 2, parentTaskId: 'y' }),
    ];
    const costs = new Map([['x', cost(1)], ['y', cost(2)], ['z', cost(4)]]);
    const totals = Object.fromEntries(taskReport(tasks, costs, {}, T0).tasks.map((t) => [t.id, t.totalCostUSD]));
    expect(totals).toEqual({ x: 7, y: 7, z: 4 });
  });
});
