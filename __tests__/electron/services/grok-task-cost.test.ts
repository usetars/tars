import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { readTaskCosts, clearTaskCostCache, terminalTaskUsage } from '../../../electron/services/task-cost';
import { resetCatalogCache } from '../../../electron/services/model-catalog';
import { DATA_DIR } from '../../../electron/constants';
import type { TaskRecord } from '../../../electron/services/task-ledger';

/**
 * What a task given to a grok agent cost, read from grok's own session usage file,
 * $GROK_HOME/agent-host/sessions/<id>/usage.json (grok 2.0.21, measured on 17/12: M3, M13). The same JSON as
 * `grok usage <id>`, plus a `turnId` per turn, written again at each turn's end. Each turn's figures are its own;
 * `session{}` holds inherited history on a resume or fork. grok records no cost on a subscription: Tars prices the
 * tokens from its catalogue, or says the cost is unknown.
 *
 * How it can fail, written before the code:
 * K1. A grok task reads "not counted": its tokens are looked for in a Claude Code transcript, where grok writes none.
 * K2. The cached part is counted twice: grok's inputTokens holds cachedReadTokens and cacheCreationTokens, and
 *     Tars's counts keep the uncached input apart from the cached read.
 * K3. A resumed session's earlier turn is billed to its new task: the turn's own endedAt assigns it, not the session
 *     totals.
 * K4. A fork's inherited turns are counted again in the fork task, or a sub-agent's turn listed in its parent's usage
 *     file is lost.
 * K5. A model the catalogue does not list is priced at Claude Sonnet's rate, or at 0.
 * K6. A task with no readable usage (no file, invalid JSON, no recorded turn, an invalid session id, empty or
 *     all-zero modelUsage, invalid counters) reads 0 instead of unknown: tokens null and costUSD null, never 0.
 * K7. The Usage page's totals leave grok tasks out, or count one whose tokens are unknown.
 */

const T0 = Date.UTC(2026, 11, 17, 7, 0, 0);
const SESSION = '5a64cccd-f221-489b-bc96-b8e007e7b14a';
const FORK = '25c2d7ee-4156-4720-bd34-22299e0db269';
const MODEL = 'grok-4.5';
const M = 1_000_000;
let home: string;

function task(over: Partial<TaskRecord>): TaskRecord {
  return {
    id: 'task-a', agentId: 'grok-1', projectPath: '/work/tars', worktreePath: null, provider: 'grok', model: null,
    accountId: null, source: 'agent', requesterAgentId: 'orch-1', parentTaskId: null, text: 'review it',
    startedAt: T0, endedAt: T0 + 60_000, lastAt: T0 + 60_000, outcome: 'completed', turns: 1, sessionIds: [SESSION],
    ...over,
  };
}

interface Turn {
  turnNumber: number;
  turnId: string;
  endedAt: string;
  modelUsage: Record<string, { inputTokens: number; outputTokens: number; cachedReadTokens?: number; cacheCreationTokens?: number }>;
}

const iso = (ms: number) => new Date(ms).toISOString();
const turn = (n: number, id: string, atMs: number, models: Turn['modelUsage'], turnNumber = n): Turn => ({
  turnNumber, turnId: id, endedAt: iso(atMs),
  modelUsage: Object.fromEntries(Object.entries(models).map(([model, u]) => [model, { cachedReadTokens: 0, cacheCreationTokens: 0, ...u }])),
});

function usageFile(session: string, turns: unknown[], totals = { inputTokens: 999 * M, outputTokens: 999 * M }): string {
  const file = path.join(home, '.grok', 'agent-host', 'sessions', session, 'usage.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ sessionId: session, updatedAt: iso(T0 + 90_000), session: totals, turns }));
  return file;
}

/** grok-4.5 at $1 a million tokens in, $2 out, $0.5 cached; Claude Sonnet at $3 and $15, never an unknown's rate. */
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-grok-cost-'));
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(path.join(DATA_DIR, 'model-catalog.json'), JSON.stringify({
    xai: { models: { 'grok-4.5': { id: 'grok-4.5', name: 'Grok 4.5', cost: { input: 1, output: 2, cache_read: 0.5 } } } },
    anthropic: { models: { 'claude-sonnet-5': { id: 'claude-sonnet-5', name: 'Claude Sonnet 5', cost: { input: 3, output: 15, cache_read: 0.3 } } } },
  }));
  resetCatalogCache();
  clearTaskCostCache();
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

describe('what a task given to a grok agent cost', () => {
  it('K1, K2. counted from grok\'s usage file, the cached part once', async () => {
    usageFile(SESSION, [turn(1, 'turn-1', T0 + 5_000, {
      [MODEL]: { inputTokens: 3 * M, outputTokens: M, cachedReadTokens: 2 * M },
    })]);

    const cost = (await readTaskCosts([task({})], { homeDir: home })).get('task-a')!;

    expect(cost.from).toBe('transcript');
    expect(cost.tokens).toEqual({ input: M, output: M, cacheRead: 2 * M, cacheWrite: 0 });
    // 1 M in at $1, 1 M out at $2, 2 M cached at $0.5.
    expect(cost.costUSD).toBeCloseTo(4, 9);
    expect(cost.byModel).toEqual({ [MODEL]: expect.closeTo(4, 9) });
  });

  it('K3. two tasks of one session: each its own turns, never the session totals', async () => {
    usageFile(SESSION, [
      turn(1, 'turn-1', T0 + 5_000, { [MODEL]: { inputTokens: M, outputTokens: 0 } }),
      turn(2, 'turn-2', T0 + 75_000, { [MODEL]: { inputTokens: 0, outputTokens: M } }),
    ]);
    const tasks = [task({ id: 'a' }), task({ id: 'b', startedAt: T0 + 70_000, endedAt: T0 + 80_000 })];

    const costs = await readTaskCosts(tasks, { homeDir: home });

    expect(costs.get('a')?.tokens).toEqual({ input: M, output: 0, cacheRead: 0, cacheWrite: 0 });
    expect(costs.get('b')?.tokens).toEqual({ input: 0, output: M, cacheRead: 0, cacheWrite: 0 });
  });

  it('K4. a fork pays only its own turn, and a sub-agent\'s turn is counted in its parent\'s task', async () => {
    const inherited = [
      turn(1, 'turn-1', T0 + 5_000, { [MODEL]: { inputTokens: M, outputTokens: 0 } }),
      turn(1, 'sub-turn', T0 + 6_000, { [MODEL]: { inputTokens: 2 * M, outputTokens: 0 } }),
    ];
    usageFile(SESSION, inherited);
    usageFile(FORK, [
      ...inherited,
      turn(3, 'fork-turn', T0 + 80_000, { [MODEL]: { inputTokens: 0, outputTokens: 3 * M } }),
    ]);
    const tasks = [
      task({ id: 'parent', sessionIds: [SESSION] }),
      task({ id: 'fork', sessionIds: [FORK], startedAt: T0 + 70_000, endedAt: T0 + 90_000 }),
    ];

    const costs = await readTaskCosts(tasks, { homeDir: home });

    expect(costs.get('parent')?.tokens).toEqual({ input: 3 * M, output: 0, cacheRead: 0, cacheWrite: 0 });
    expect(costs.get('fork')?.tokens).toEqual({ input: 0, output: 3 * M, cacheRead: 0, cacheWrite: 0 });
  });

  it('K5. a model the catalogue does not list: tokens counted, cost unknown, never Sonnet\'s', async () => {
    usageFile(SESSION, [turn(1, 'turn-1', T0 + 5_000, { 'grok-unlisted': { inputTokens: M, outputTokens: M } })]);

    const cost = (await readTaskCosts([task({})], { homeDir: home })).get('task-a')!;

    expect(cost.tokens).toEqual({ input: M, output: M, cacheRead: 0, cacheWrite: 0 });
    expect(cost.costUSD).toBeNull();
    expect(cost.byModel).toEqual({});
    expect(cost.tokensByModel).toEqual({ 'grok-unlisted': { input: M, output: M, cacheRead: 0, cacheWrite: 0 } });
  });

  it('K6. missing, invalid or empty usage is unknown, never 0', async () => {
    const costs = await readTaskCosts([
      task({ id: 'missing' }),
      task({ id: 'bad-id', sessionIds: ['not-a-uuid'] }),
    ], { homeDir: home });
    expect(costs.get('missing')).toMatchObject({ costUSD: null, tokens: null, from: null, partial: false });
    expect(costs.get('bad-id')).toMatchObject({ costUSD: null, tokens: null, from: null });

    const invalid = usageFile(SESSION, []);
    fs.writeFileSync(invalid, 'not json');
    expect((await readTaskCosts([task({ id: 'invalid' })], { homeDir: home })).get('invalid'))
      .toMatchObject({ costUSD: null, tokens: null, from: null });

    usageFile(SESSION, []);
    expect((await readTaskCosts([task({ id: 'empty' })], { homeDir: home })).get('empty'))
      .toMatchObject({ costUSD: null, tokens: null, from: null });

    usageFile(SESSION, [turn(1, 'turn-1', T0 + 5_000, {})]);
    expect((await readTaskCosts([task({ id: 'no-model' })], { homeDir: home })).get('no-model'))
      .toMatchObject({ costUSD: null, tokens: null, from: null });

    usageFile(SESSION, [turn(1, 'turn-1', T0 + 5_000, { [MODEL]: { inputTokens: 0, outputTokens: 0 } })]);
    expect((await readTaskCosts([task({ id: 'zero-model' })], { homeDir: home })).get('zero-model'))
      .toMatchObject({ costUSD: null, tokens: null, from: null });
  });

  it('K6. a zero-token model beside a counted one is never published as a zero line', async () => {
    usageFile(SESSION, [turn(1, 'turn-1', T0 + 5_000, {
      [MODEL]: { inputTokens: M, outputTokens: 0 },
      'grok-empty': { inputTokens: 0, outputTokens: 0 },
    })]);
    const known = task({ id: 'known' });
    const costs = await readTaskCosts([known], { homeDir: home });
    const rows = terminalTaskUsage([known], costs);
    expect(rows).toHaveLength(1);
    expect(rows[0].model).toBe(MODEL);
    expect(costs.get('known')?.tokensByModel).toEqual({ [MODEL]: { input: M, output: 0, cacheRead: 0, cacheWrite: 0 } });
  });

  it('K6. one session readable and one missing: counted in part, never a silent zero', async () => {
    usageFile(SESSION, [turn(1, 'turn-1', T0 + 5_000, { [MODEL]: { inputTokens: M, outputTokens: 0 } })]);

    const cost = (await readTaskCosts([task({ sessionIds: [SESSION, FORK] })], { homeDir: home })).get('task-a')!;

    expect(cost.tokens).toEqual({ input: M, output: 0, cacheRead: 0, cacheWrite: 0 });
    expect(cost.partial).toBe(true);
  });

  it('K7. the Usage page counts a grok task at its tokens and price, and leaves an unknown one out', async () => {
    usageFile(SESSION, [turn(1, 'turn-1', T0 + 5_000, { [MODEL]: { inputTokens: 3 * M, outputTokens: M, cachedReadTokens: 2 * M } })]);
    const known = task({ id: 'known' });
    const unknown = task({ id: 'unknown', sessionIds: [FORK] });
    const costs = await readTaskCosts([known, unknown], { homeDir: home });

    const rows = terminalTaskUsage([known, unknown], costs);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ provider: 'grok', model: MODEL, inputTokens: M, outputTokens: M, cachedReadTokens: 2 * M, transport: 'pty' });
    expect(rows[0].costUSD).toBeCloseTo(4, 9);
  });
});
