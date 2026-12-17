import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { readTaskCosts, clearTaskCostCache } from '../../../electron/services/task-cost';
import { resetCatalogCache } from '../../../electron/services/model-catalog';
import { DATA_DIR } from '../../../electron/constants';
import type { TaskRecord } from '../../../electron/services/task-ledger';

/**
 * What a task given to a codex agent cost, read from codex's own rollout,
 * $CODEX_HOME/sessions/<y>/<m>/<d>/rollout-<time>-<session>.jsonl (BAC-906 line 9).
 *
 * Measured on codex-cli 0.163.0 (rollouts of 16/12 and 17/12, DeepSeek behind a `tars` model provider): after each
 * request codex writes an `event_msg` `token_count` whose `info.total_token_usage` is the session's running total
 * and `info.last_token_usage` that one request. `input_tokens` holds `cached_input_tokens`, and `output_tokens`
 * holds `reasoning_output_tokens` (`total_tokens` = input + output). The model is the one the latest `turn_context`
 * names. Around an interrupt codex writes the same token_count twice, totals unchanged (5 times in one rollout of
 * 16/12): the second is no new request. The first token_count of a session may have `info: null`.
 *
 * How it can fail, written before the code:
 * C1. A codex task reads "not counted": its tokens are looked for under ~/.claude/projects only.
 * C2. The session's running total is taken as the task's: the second task of a session pays for the first.
 * C3. The cached part counted twice, in input and in cache reads; or the reasoning added on top of an output that
 *     already holds it.
 * C4. A token_count repeated with the same totals (no new request) counted again: summing `last_token_usage`
 *     does exactly that.
 * C5. A resumed session gives a negative figure, or counts the earlier conversation again: its totals go on from
 *     where they were, or start again from zero, in the same rollout.
 * C6. `info: null`, a line that is not JSON, or a line of another kind, counted or stops the reading.
 * C7. A model the catalogue does not know is priced at a guess (Claude's Sonnet, the Claude reader's fallback) or
 *     at 0: its tokens are known, its cost is not.
 * C8. A request priced at another model than the one its turn ran on: the model changes within the session (/model).
 * C9. A rollout still being written is read again whole and a request counted twice, or a new one never.
 * C10. A session id that is no codex id, or one whose rollout is not there: counted as 0 instead of not counted.
 * The proof the owner asked for: two tasks in a session, a resume, a third task, and the three add up to the session.
 */

const T0 = Date.UTC(2026, 11, 17, 5, 0, 0);
const SESSION = '01a28260-073c-78d1-b3ad-16c7a06a554f';
const OTHER = '01a28043-68bf-7d63-ab47-c8c6e13f2e0d';
const MODEL = 'gpt-5.5-codex';
let home: string;

function task(over: Partial<TaskRecord>): TaskRecord {
  return {
    id: 'task-a', agentId: 'codex-1', projectPath: '/work/tars', worktreePath: null, provider: 'codex', model: null,
    accountId: null, source: 'agent', requesterAgentId: 'orch-1', parentTaskId: null, text: 'review it',
    startedAt: T0, endedAt: T0 + 60_000, lastAt: T0 + 60_000, outcome: 'completed', turns: 1, sessionIds: [SESSION],
    ...over,
  };
}

const iso = (ms: number) => new Date(ms).toISOString();
type Usage = { input: number; cached: number; output: number; reasoning?: number };
const usage = (u: Usage) => ({
  input_tokens: u.input, cached_input_tokens: u.cached, cache_write_input_tokens: 0, output_tokens: u.output,
  reasoning_output_tokens: u.reasoning ?? 0, total_tokens: u.input + u.output,
});

/** The session's head, as codex 0.163 writes it. */
const meta = (atMs: number, id = SESSION) => ({
  timestamp: iso(atMs), type: 'session_meta',
  payload: { id, timestamp: iso(atMs), cwd: '/work/tars', originator: 'codex_cli_rs', cli_version: '0.163.0', source: 'cli', model_provider: 'openai' },
});
const started = (atMs: number, turn: string) => ({ timestamp: iso(atMs), type: 'event_msg', payload: { type: 'task_started', turn_id: turn, model_context_window: 950000 } });
const context = (atMs: number, turn: string, model = MODEL) => ({
  timestamp: iso(atMs), type: 'turn_context',
  payload: { turn_id: turn, cwd: '/work/tars', approval_policy: 'never', sandbox_policy: { type: 'danger-full-access' }, model, effort: 'medium', summary: 'auto' },
});
/** A token_count: the session's total so far, and the last request. */
const count = (atMs: number, total: Usage, last: Usage) => ({
  timestamp: iso(atMs), type: 'event_msg',
  payload: {
    type: 'token_count',
    info: { total_token_usage: usage(total), last_token_usage: usage(last), model_context_window: 950000 },
    rate_limits: { limit_id: 'codex', limit_name: null, primary: null, secondary: null, credits: null, plan_type: null },
  },
});
const complete = (atMs: number, turn: string) => ({ timestamp: iso(atMs), type: 'event_msg', payload: { type: 'task_complete', turn_id: turn, last_agent_message: 'done' } });

function rolloutPath(id: string, atMs = T0): string {
  const d = new Date(atMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  const day = path.join(String(d.getUTCFullYear()), pad(d.getUTCMonth() + 1), pad(d.getUTCDate()));
  return path.join(home, '.codex', 'sessions', day, `rollout-2026-12-17T09-00-00-${id}.jsonl`);
}

function write(id: string, lines: unknown[], append = false): string {
  const file = rolloutPath(id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = lines.map((l) => typeof l === 'string' ? l : JSON.stringify(l)).join('\n') + '\n';
  if (append) fs.appendFileSync(file, text); else fs.writeFileSync(file, text);
  return file;
}

/**
 * gpt-5.5-codex at $1 a million tokens in, $2 out, $0.5 cached, so the costs below read as token counts;
 * gpt-5.5-mini at $10 in; Claude Sonnet at $3 and $15, the rate an unknown model must never take.
 */
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-codex-cost-'));
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(path.join(DATA_DIR, 'model-catalog.json'), JSON.stringify({
    openai: { models: {
      'gpt-5.5-codex': { id: 'gpt-5.5-codex', name: 'GPT-5.5 Codex', cost: { input: 1, output: 2, cache_read: 0.5 } },
      'gpt-5.5-mini': { id: 'gpt-5.5-mini', name: 'GPT-5.5 mini', cost: { input: 10, output: 20, cache_read: 1 } },
    } },
    anthropic: { models: { 'claude-sonnet-5': { id: 'claude-sonnet-5', name: 'Claude Sonnet 5', cost: { input: 3, output: 15, cache_read: 0.3 } } } },
  }));
  resetCatalogCache();
  clearTaskCostCache();
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

const M = 1_000_000;

describe('what a task given to a codex agent cost', () => {
  it('C1, C3. counted from codex\'s rollout, the cached part and the reasoning once', async () => {
    write(SESSION, [
      meta(T0 + 10), started(T0 + 20, 't1'), context(T0 + 30, 't1'),
      // 3 M in, of which 2 M cached; 1 M out, of which 0.4 M reasoning.
      count(T0 + 5_000, { input: 3 * M, cached: 2 * M, output: M, reasoning: 400_000 }, { input: 3 * M, cached: 2 * M, output: M, reasoning: 400_000 }),
      complete(T0 + 5_010, 't1'),
    ]);

    const cost = (await readTaskCosts([task({})], { homeDir: home })).get('task-a')!;

    expect(cost.from).toBe('transcript');
    expect(cost.tokens).toEqual({ input: M, output: M, cacheRead: 2 * M, cacheWrite: 0 });
    // 1 M in at $1, 1 M out at $2, 2 M cached at $0.5.
    expect(cost.costUSD).toBeCloseTo(4, 9);
    expect(cost.byModel).toEqual({ [MODEL]: expect.closeTo(4, 9) });
  });

  it('C2. two tasks of one session: each its own requests, never the running total', async () => {
    write(SESSION, [
      meta(T0 + 10), started(T0 + 20, 't1'), context(T0 + 30, 't1'),
      count(T0 + 5_000, { input: M, cached: 0, output: 0 }, { input: M, cached: 0, output: 0 }),
      count(T0 + 6_000, { input: 3 * M, cached: 0, output: 0 }, { input: 2 * M, cached: 0, output: 0 }),
      complete(T0 + 6_010, 't1'),
      started(T0 + 70_000, 't2'), context(T0 + 70_010, 't2'),
      count(T0 + 75_000, { input: 3 * M, cached: 0, output: M }, { input: 0, cached: 0, output: M }),
      complete(T0 + 75_010, 't2'),
    ]);
    const tasks = [task({ id: 'a' }), task({ id: 'b', startedAt: T0 + 70_000, endedAt: T0 + 80_000 })];

    const costs = await readTaskCosts(tasks, { homeDir: home });

    expect(costs.get('a')?.tokens).toEqual({ input: 3 * M, output: 0, cacheRead: 0, cacheWrite: 0 });
    expect(costs.get('b')?.tokens).toEqual({ input: 0, output: M, cacheRead: 0, cacheWrite: 0 });
  });

  it('C4. a token_count written again with the same totals is no new request', async () => {
    const same = { input: 2 * M, cached: 0, output: M };
    write(SESSION, [
      meta(T0 + 10), started(T0 + 20, 't1'), context(T0 + 30, 't1'),
      count(T0 + 5_000, same, same),
      count(T0 + 9_000, same, same),
      { timestamp: iso(T0 + 9_001), type: 'event_msg', payload: { type: 'turn_aborted', turn_id: 't1', reason: 'interrupted' } },
    ]);

    const cost = (await readTaskCosts([task({})], { homeDir: home })).get('task-a')!;

    expect(cost.tokens).toEqual({ input: 2 * M, output: M, cacheRead: 0, cacheWrite: 0 });
  });

  it('C5. a resume whose totals go on, or start again from zero, is never negative and never counted twice', async () => {
    write(SESSION, [
      meta(T0 + 10), started(T0 + 20, 't1'), context(T0 + 30, 't1'),
      count(T0 + 5_000, { input: 4 * M, cached: 0, output: 0 }, { input: 4 * M, cached: 0, output: 0 }),
      complete(T0 + 5_010, 't1'),
      // Resumed: the totals go on from 4 M.
      meta(T0 + 100_000), started(T0 + 100_010, 't2'), context(T0 + 100_020, 't2'),
      count(T0 + 105_000, { input: 5 * M, cached: 0, output: 0 }, { input: M, cached: 0, output: 0 }),
      complete(T0 + 105_010, 't2'),
      // Resumed again, by a codex whose totals start from zero.
      meta(T0 + 200_000), started(T0 + 200_010, 't3'), context(T0 + 200_020, 't3'),
      count(T0 + 205_000, { input: 2 * M, cached: 0, output: 0 }, { input: 2 * M, cached: 0, output: 0 }),
      complete(T0 + 205_010, 't3'),
    ]);
    const tasks = [
      task({ id: 'a' }),
      task({ id: 'b', startedAt: T0 + 100_000, endedAt: T0 + 110_000 }),
      task({ id: 'c', startedAt: T0 + 200_000, endedAt: T0 + 210_000 }),
    ];

    const costs = await readTaskCosts(tasks, { homeDir: home });

    expect(costs.get('a')?.tokens?.input).toBe(4 * M);
    expect(costs.get('b')?.tokens?.input).toBe(M);
    expect(costs.get('c')?.tokens?.input).toBe(2 * M);
  });

  it('the owner\'s proof: two tasks in a session, a resume, a third, adding up to the session', async () => {
    const lines = [
      meta(T0 + 10), started(T0 + 20, 't1'), context(T0 + 30, 't1'),
      count(T0 + 5_000, { input: 1_200_000, cached: 200_000, output: 30_000 }, { input: 1_200_000, cached: 200_000, output: 30_000 }),
      count(T0 + 6_000, { input: 2_500_000, cached: 1_100_000, output: 50_000 }, { input: 1_300_000, cached: 900_000, output: 20_000 }),
      complete(T0 + 6_010, 't1'),
      started(T0 + 60_000, 't2'), context(T0 + 60_010, 't2'),
      count(T0 + 65_000, { input: 4_000_000, cached: 2_400_000, output: 90_000 }, { input: 1_500_000, cached: 1_300_000, output: 40_000 }),
      complete(T0 + 65_010, 't2'),
      meta(T0 + 120_000), started(T0 + 120_010, 't3'), context(T0 + 120_020, 't3'),
      count(T0 + 125_000, { input: 5_600_000, cached: 3_800_000, output: 100_000 }, { input: 1_600_000, cached: 1_400_000, output: 10_000 }),
      complete(T0 + 125_010, 't3'),
    ];
    write(SESSION, lines);
    const tasks = [
      task({ id: 'a' }),
      task({ id: 'b', startedAt: T0 + 60_000, endedAt: T0 + 70_000 }),
      task({ id: 'c', startedAt: T0 + 120_000, endedAt: T0 + 130_000 }),
    ];

    const costs = await readTaskCosts(tasks, { homeDir: home });

    const sum = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    for (const id of ['a', 'b', 'c']) {
      const t = costs.get(id)!.tokens!;
      for (const k of Object.keys(sum) as Array<keyof typeof sum>) sum[k] += t[k];
    }
    // The session's last total: 5.6 M in, of which 3.8 M cached; 0.1 M out.
    expect(sum).toEqual({ input: 1_800_000, output: 100_000, cacheRead: 3_800_000, cacheWrite: 0 });
  });

  it('C6. info null, a broken line and other kinds of line are skipped, the rest still read', async () => {
    write(SESSION, [
      meta(T0 + 10), started(T0 + 20, 't1'), context(T0 + 30, 't1'),
      { timestamp: iso(T0 + 40), type: 'event_msg', payload: { type: 'token_count', info: null, rate_limits: null } },
      '{"timestamp":"2026-12-17T05:00:00.050Z","type":"event_msg","payload":{"type":"token_co',
      { timestamp: iso(T0 + 60), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'token_count' }] } },
      count(T0 + 5_000, { input: M, cached: 0, output: 0 }, { input: M, cached: 0, output: 0 }),
    ]);

    const cost = (await readTaskCosts([task({})], { homeDir: home })).get('task-a')!;

    expect(cost.tokens).toEqual({ input: M, output: 0, cacheRead: 0, cacheWrite: 0 });
  });

  it('C7. a model the catalogue does not know: its tokens counted, its cost unknown, never Sonnet\'s nor 0', async () => {
    write(SESSION, [
      meta(T0 + 10), started(T0 + 20, 't1'), context(T0 + 30, 't1', 'DeepSeek-V4.1-Flash-1214'),
      count(T0 + 5_000, { input: M, cached: 0, output: M }, { input: M, cached: 0, output: M }),
    ]);

    const cost = (await readTaskCosts([task({})], { homeDir: home })).get('task-a')!;

    expect(cost.tokens).toEqual({ input: M, output: M, cacheRead: 0, cacheWrite: 0 });
    expect(cost.costUSD).toBeNull();
    expect(cost.byModel).toEqual({});
  });

  it('C8. each request at the price of the model its turn ran on', async () => {
    write(SESSION, [
      meta(T0 + 10), started(T0 + 20, 't1'), context(T0 + 30, 't1'),
      count(T0 + 5_000, { input: M, cached: 0, output: 0 }, { input: M, cached: 0, output: 0 }),
      complete(T0 + 5_010, 't1'),
      started(T0 + 20_000, 't2'), context(T0 + 20_010, 't2', 'gpt-5.5-mini'),
      count(T0 + 25_000, { input: 2 * M, cached: 0, output: 0 }, { input: M, cached: 0, output: 0 }),
    ]);

    const cost = (await readTaskCosts([task({})], { homeDir: home })).get('task-a')!;

    // 1 M at $1, then 1 M at $10.
    expect(cost.costUSD).toBeCloseTo(11, 9);
    expect(cost.byModel).toEqual({ [MODEL]: expect.closeTo(1, 9), 'gpt-5.5-mini': expect.closeTo(10, 9) });
  });

  it('C9. a rollout still being written: each request counted once, the new one too', async () => {
    write(SESSION, [
      meta(T0 + 10), started(T0 + 20, 't1'), context(T0 + 30, 't1'),
      count(T0 + 5_000, { input: M, cached: 0, output: 0 }, { input: M, cached: 0, output: 0 }),
    ]);
    const first = (await readTaskCosts([task({})], { homeDir: home })).get('task-a')!;
    write(SESSION, [count(T0 + 9_000, { input: 3 * M, cached: 0, output: 0 }, { input: 2 * M, cached: 0, output: 0 })], true);
    // A later mtime: the cache knows the file by its size and its date.
    const file = rolloutPath(SESSION);
    fs.utimesSync(file, new Date(T0 + 10_000), new Date(T0 + 10_000));

    const second = (await readTaskCosts([task({})], { homeDir: home })).get('task-a')!;

    expect(first.tokens?.input).toBe(M);
    expect(second.tokens?.input).toBe(3 * M);
  });

  it('C10. no rollout, or no codex id: not counted, never 0', async () => {
    write(OTHER, [meta(T0 + 10, OTHER), count(T0 + 5_000, { input: M, cached: 0, output: 0 }, { input: M, cached: 0, output: 0 })]);
    const tasks = [task({ id: 'gone' }), task({ id: 'odd', sessionIds: ['../../etc/passwd'] })];

    const costs = await readTaskCosts(tasks, { homeDir: home });

    for (const id of ['gone', 'odd']) {
      expect(costs.get(id)).toMatchObject({ costUSD: null, tokens: null, from: null });
    }
  });

  it('a claude agent\'s task is still read from Claude Code\'s transcript, never from a rollout', async () => {
    write(SESSION, [meta(T0 + 10), count(T0 + 5_000, { input: M, cached: 0, output: 0 }, { input: M, cached: 0, output: 0 })]);

    const cost = (await readTaskCosts([task({ provider: 'claude' })], { homeDir: home })).get('task-a')!;

    expect(cost.tokens).toBeNull();
  });
});
