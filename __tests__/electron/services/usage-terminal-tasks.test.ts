import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { computeTranscriptUsage, clearTranscriptUsageCache } from '../../../electron/services/transcript-usage';
import { usageByProvider, ledgerPath, type UsageEntry } from '../../../electron/services/usage-ledger';
import { readTaskCosts, clearTaskCostCache, terminalTaskUsage } from '../../../electron/services/task-cost';
import { resetCatalogCache } from '../../../electron/services/model-catalog';
import { DATA_DIR } from '../../../electron/constants';
import type { TaskRecord } from '../../../electron/services/task-ledger';

/**
 * The Usage page's totals, and what in them is known (BAC-906 line 9, the 2.1.0 of 17/12: Claude and Codex).
 *
 * The page adds Claude Code's transcripts (claude:getData) to the usage ledger's rows (usage:by-provider), which
 * since 2.0.4 hold no turn at all: nothing is delegated over ACP any more. A task typed into a codex agent's terminal
 * was in neither, so the page's totals left codex out entirely.
 *
 * How it can fail, written before the code:
 * U1. A terminal task of a CLI that writes no Claude Code transcript (codex, Qwen Code, the Antigravity CLI, and
 *     opencode from its own turns) is in no total of the page.
 * U2. A claude task is counted twice: its replies are in Claude Code's transcripts already, which the page reads; so is
 *     an API-key provider's, which runs the claude binary. An ACP run is in the ledger already.
 * U3. A row whose tokens have no known price reads $0, the same as a free one: nothing tells the window that 0 is
 *     unknown there (a ledger turn recorded with no cost, a codex model the catalogue does not list).
 * U4. A model of Claude Code's transcripts that the catalogue does not know (Kimi, GLM, a local Ollama model through
 *     the claude binary) is priced at Claude Sonnet's rate on the page, and nothing names it as unpriced.
 * U5. A task with no tokens known is counted as a task of 0 tokens.
 */

const HOUR = 3_600_000;
const NOW = Date.now();
const T0 = NOW - 2 * HOUR;
const SESSION = '01a28260-073c-78d1-b3ad-16c7a06a554f';
const M = 1_000_000;
let home: string;
let savedConfigDir: string | undefined;

function task(over: Partial<TaskRecord>): TaskRecord {
  return {
    id: 'task-a', agentId: 'codex-1', projectPath: '/work/tars', worktreePath: null, provider: 'codex', model: null,
    accountId: null, source: 'agent', requesterAgentId: 'orch-1', parentTaskId: null, text: 'review it',
    startedAt: T0, endedAt: T0 + 60_000, lastAt: T0 + 60_000, outcome: 'completed', turns: 2, sessionIds: [SESSION],
    ...over,
  };
}

const iso = (ms: number) => new Date(ms).toISOString();
const usage = (input: number, cached: number, output: number) => ({
  input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: 0, output_tokens: output, reasoning_output_tokens: 0, total_tokens: input + output,
});

/** A codex rollout of one request, as codex 0.163 writes it. */
function rollout(model: string, input: number, cached: number, output: number): void {
  const d = new Date(T0);
  const pad = (n: number) => String(n).padStart(2, '0');
  const file = path.join(home, '.codex', 'sessions', String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate()), `rollout-x-${SESSION}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, [
    { timestamp: iso(T0 + 10), type: 'session_meta', payload: { id: SESSION, timestamp: iso(T0 + 10), cwd: '/work/tars', cli_version: '0.163.0', source: 'cli' } },
    { timestamp: iso(T0 + 30), type: 'turn_context', payload: { turn_id: 't1', cwd: '/work/tars', model } },
    { timestamp: iso(T0 + 5_000), type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: usage(input, cached, output), last_token_usage: usage(input, cached, output) } } },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n');
}

function claudeTranscript(session: string, model: string): void {
  const dir = path.join(home, '.claude', 'projects', 'demo');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${session}.jsonl`), JSON.stringify({
    type: 'assistant', requestId: `req-${session}`, timestamp: iso(NOW - HOUR),
    message: { id: `msg-${session}`, model, usage: { input_tokens: M, output_tokens: 0 } },
  }) + '\n');
}

/** gpt-5.5-codex at $1 a million in, $2 out, $0.5 cached; Claude Opus 5 at $5 in; Sonnet at $3, never an unknown's rate. */
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-usage-tasks-'));
  savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
  delete process.env.CLAUDE_CONFIG_DIR;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.rmSync(ledgerPath(), { force: true });
  fs.writeFileSync(path.join(DATA_DIR, 'model-catalog.json'), JSON.stringify({
    openai: { models: { 'gpt-5.5-codex': { id: 'gpt-5.5-codex', name: 'GPT-5.5 Codex', cost: { input: 1, output: 2, cache_read: 0.5 } } } },
    anthropic: { models: {
      'claude-opus-5': { id: 'claude-opus-5', name: 'Claude Opus 5', cost: { input: 5, output: 25, cache_read: 0.5 } },
      'claude-sonnet-5': { id: 'claude-sonnet-5', name: 'Claude Sonnet 5', cost: { input: 3, output: 15, cache_read: 0.3 } },
    } },
  }));
  resetCatalogCache();
  clearTaskCostCache();
  clearTranscriptUsageCache();
});

afterEach(() => {
  if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
  fs.rmSync(ledgerPath(), { force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

describe('the Usage page counts the tasks of the terminals', () => {
  it('U1. a codex task is in the days, the hours and the providers, at its tokens and its price', async () => {
    rollout('gpt-5.5-codex', 3 * M, 2 * M, M);
    const tasks = [task({})];
    const extra = terminalTaskUsage(tasks, await readTaskCosts(tasks, { homeDir: home }));

    const usage = usageByProvider(undefined, extra);

    const day = usage.daily.find((r) => r.provider === 'codex')!;
    expect(day).toMatchObject({ model: 'gpt-5.5-codex', inputTokens: M, outputTokens: M, cachedReadTokens: 2 * M, cachedWriteTokens: 0, costKnown: true });
    // 1 M in at $1, 1 M out at $2, 2 M cached at $0.5.
    expect(day.costUSD).toBeCloseTo(4, 9);
    expect(usage.hourly.find((r) => r.provider === 'codex')).toMatchObject({ hour: Math.floor(T0 / HOUR) * HOUR, costKnown: true });
    expect(usage.providers.find((p) => p.provider === 'codex')).toMatchObject({ inputTokens: M, outputTokens: M, costKnown: true, models: ['gpt-5.5-codex'] });
  });

  it('U2. a claude task, a key provider\'s task, and an ACP run are not counted again', async () => {
    const tasks = [
      task({ id: 'claude', provider: 'claude' }),
      task({ id: 'kimi', provider: 'moonshot' }),
      task({ id: 'acp', acp: { inputTokens: M, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, costUSD: 1 } }),
    ];
    const costs = new Map(tasks.map((t) => [t.id, { costUSD: 1, tokens: { input: M, output: 0, cacheRead: 0, cacheWrite: 0 }, byModel: { m: 1 }, tokensByModel: { m: { input: M, output: 0, cacheRead: 0, cacheWrite: 0 } }, from: 'transcript' as const, partial: false }]));

    expect(terminalTaskUsage(tasks, costs)).toEqual([]);
  });

  it('U3. a codex model with no known price: its tokens are counted, its row says its cost is not known', async () => {
    rollout('DeepSeek-V4.1-Flash-1214', M, 0, M);
    const tasks = [task({})];
    const extra = terminalTaskUsage(tasks, await readTaskCosts(tasks, { homeDir: home }));

    const usage = usageByProvider(undefined, extra);

    expect(usage.daily.find((r) => r.provider === 'codex')).toMatchObject({ inputTokens: M, outputTokens: M, costUSD: 0, costKnown: false });
    expect(usage.providers.find((p) => p.provider === 'codex')).toMatchObject({ costKnown: false });
  });

  it('U3. a ledger turn recorded with no cost reads unknown, one with a cost known', () => {
    const line = (o: Partial<UsageEntry>) => JSON.stringify({ ts: iso(NOW - HOUR), agentId: 'a1', provider: 'codex', model: 'gpt-5', inputTokens: 1000, outputTokens: 100, transport: 'acp', ...o });
    fs.mkdirSync(path.dirname(ledgerPath()), { recursive: true });
    fs.writeFileSync(ledgerPath(), [line({ costUSD: 0.5 }), line({ provider: 'gemini', model: 'gemini-x' })].join('\n') + '\n');

    const usage = usageByProvider();

    expect(usage.daily.find((r) => r.provider === 'codex')).toMatchObject({ costUSD: 0.5, costKnown: true });
    expect(usage.daily.find((r) => r.provider === 'gemini')).toMatchObject({ costUSD: 0, costKnown: false });
    expect(usage.hourly.find((r) => r.provider === 'gemini')).toMatchObject({ costKnown: false });
    expect(usage.providers.find((p) => p.provider === 'gemini')).toMatchObject({ costKnown: false });
  });

  it('U4. a model of Claude Code\'s transcripts with no known price costs nothing on the page, and is named unpriced', async () => {
    claudeTranscript('sess-kimi', 'kimi-k3-preview');
    claudeTranscript('sess-opus', 'claude-opus-5');

    const result = await computeTranscriptUsage(home);

    expect(result.modelUsage['kimi-k3-preview'].costUSD).toBe(0);
    expect(result.modelUsage['claude-opus-5'].costUSD).toBeCloseTo(5, 9);
    expect(result.unpricedModels).toEqual(['kimi-k3-preview']);
  });

  it('U5. a task whose tokens are not known is in no row', async () => {
    const tasks = [task({ sessionIds: [] })];

    expect(terminalTaskUsage(tasks, await readTaskCosts(tasks, { homeDir: home }))).toEqual([]);
  });

  it('U6. an opencode task is in the totals at its tokens and its price, read from its turns', async () => {
    const catalog = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'model-catalog.json'), 'utf8'));
    catalog.opencode = { models: { 'DeepSeek-V4.1-Flash-1214': { id: 'DeepSeek-V4.1-Flash-1214', name: 'DeepSeek V4.1 Flash', cost: { input: 1, output: 2, cache_read: 0.5 } } } };
    fs.writeFileSync(path.join(DATA_DIR, 'model-catalog.json'), JSON.stringify(catalog));
    resetCatalogCache();
    const tasks = [task({
      id: 'oc', provider: 'opencode', sessionIds: ['ses_open'],
      usageByModel: { 'DeepSeek-V4.1-Flash-1214': { input: M, output: M, cacheRead: 2 * M, cacheWrite: 0 } },
      usageTurns: 1, sessionedTurns: 1,
    })];

    const extra = terminalTaskUsage(tasks, await readTaskCosts(tasks, { homeDir: home }));
    const usage = usageByProvider(undefined, extra);

    const day = usage.daily.find((r) => r.provider === 'opencode')!;
    expect(day).toMatchObject({ model: 'DeepSeek-V4.1-Flash-1214', inputTokens: M, outputTokens: M, cachedReadTokens: 2 * M, cachedWriteTokens: 0, costKnown: true });
    // 1 M in at $1, 1 M out at $2, 2 M cached at $0.5.
    expect(day.costUSD).toBeCloseTo(4, 9);
    expect(usage.providers.find((p) => p.provider === 'opencode')).toMatchObject({ costKnown: true, models: ['DeepSeek-V4.1-Flash-1214'] });
  });

  it('U7. an opencode task on a model with no known price: its tokens are counted, its cost unknown, never 0', async () => {
    const tasks = [task({
      id: 'oc', provider: 'opencode', sessionIds: ['ses_open'],
      usageByModel: { 'DeepSeek-V4.1-Flash-1214': { input: M, output: M, cacheRead: 0, cacheWrite: 0 } },
      usageTurns: 1, sessionedTurns: 1,
    })];

    const costs = await readTaskCosts(tasks, { homeDir: home });
    expect(costs.get('oc')).toMatchObject({ costUSD: null, tokens: { input: M, output: M } });
    const usage = usageByProvider(undefined, terminalTaskUsage(tasks, costs));
    expect(usage.daily.find((r) => r.provider === 'opencode')).toMatchObject({ inputTokens: M, outputTokens: M, costUSD: 0, costKnown: false });
    expect(usage.providers.find((p) => p.provider === 'opencode')).toMatchObject({ costKnown: false });
  });
});
