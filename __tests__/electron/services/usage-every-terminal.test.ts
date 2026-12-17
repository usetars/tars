import { describe, it, expect } from 'vitest';
import { terminalTaskUsage, type TaskCost } from '../../../electron/services/task-cost';
import { getProvider } from '../../../electron/providers';
import type { TaskRecord } from '../../../electron/services/task-ledger';
import type { AgentProvider } from '../../../electron/types';

/**
 * Which terminal tasks the Usage page's totals count (BAC-906 line 9, for 2.1.1, the orchestrator's rule of 17/12):
 * every one whose CLI does not run the claude binary, as the providers' registry says (binaryName). 2.1.0 counted only
 * codex, Qwen Code and Antigravity, a list: a gemini, Kilo or Pi fleet had its tokens on each task and none in the tiles.
 *
 * How it can fail, written before the code:
 * R1. A task of a CLI that is not claude but is missing from a hand-kept list (gemini, whose tokens come from its
 *     turns) is in no total.
 * R2. A task of an API-key provider (Kimi, DeepSeek, OpenRouter...) is counted again: it runs the claude binary, so its
 *     replies are in Claude Code's transcripts, which the page already reads.
 * R3. A provider id the registry does not know is taken for a CLI of its own: Tars runs it on Claude (getProvider's
 *     fallback), so it is in the transcripts too.
 * R4. A task of a CLI whose tokens Tars does not read (opencode, amp, grok today) is counted as a task of 0 tokens.
 * R5. An ACP run is counted again: the ledger holds it already.
 */

const T0 = Date.UTC(2026, 11, 17, 12, 0, 0);
const M = 1_000_000;
const binaryOf = (provider: string) => getProvider(provider as AgentProvider).binaryName;

function task(id: string, provider: string, over: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id, agentId: `${provider}-1`, projectPath: '/work/tars', worktreePath: null, provider, model: null,
    accountId: null, source: 'agent', requesterAgentId: 'orch-1', parentTaskId: null, text: 'review it',
    startedAt: T0, endedAt: T0 + 60_000, lastAt: T0 + 60_000, outcome: 'completed', turns: 1, sessionIds: ['s1'],
    ...over,
  };
}

const counted = (model: string, cost: number | null): TaskCost => ({
  costUSD: cost, tokens: { input: M, output: 0, cacheRead: 0, cacheWrite: 0 },
  byModel: cost === null ? {} : { [model]: cost }, tokensByModel: { [model]: { input: M, output: 0, cacheRead: 0, cacheWrite: 0 } },
  from: 'turns', partial: false,
});
const notCounted: TaskCost = { costUSD: null, tokens: null, byModel: {}, tokensByModel: {}, from: null, partial: false };

describe('every terminal task of a CLI that is not claude counts in the usage totals', () => {
  it('R1. a gemini task, its tokens from its turns, is counted under gemini', () => {
    const tasks = [task('g', 'gemini')];

    const rows = terminalTaskUsage(tasks, new Map([['g', counted('gemini-3-pro', 2)]]), binaryOf);

    expect(rows).toEqual([expect.objectContaining({ provider: 'gemini', model: 'gemini-3-pro', inputTokens: M, costUSD: 2 })]);
  });

  it('R1. codex, Qwen Code, Antigravity and pi are still counted', () => {
    const ids = ['codex', 'qwen-code', 'antigravity', 'pi'];
    const tasks = ids.map((p) => task(p, p));

    const rows = terminalTaskUsage(tasks, new Map(ids.map((p) => [p, counted('m', null)])), binaryOf);

    expect(rows.map((r) => r.provider).sort()).toEqual([...ids].sort());
  });

  it('R2. an API-key provider\'s task, which runs the claude binary, is not counted again; nor a claude one', () => {
    const ids = ['claude', 'moonshot', 'deepseek', 'openrouter', 'qwen', 'custom-openai'];
    const tasks = ids.map((p) => task(p, p));

    expect(terminalTaskUsage(tasks, new Map(ids.map((p) => [p, counted('m', 1)])), binaryOf)).toEqual([]);
  });

  it('R3. a provider id the registry does not know runs on claude: not counted again', () => {
    const tasks = [task('x', 'no-such-cli'), task('l', 'local')];

    expect(terminalTaskUsage(tasks, new Map([['x', counted('m', 1)], ['l', counted('m', 1)]]), binaryOf)).toEqual([]);
  });

  it('R4. a task whose tokens are not read is in no row', () => {
    const tasks = [task('o', 'opencode'), task('a', 'amp')];

    expect(terminalTaskUsage(tasks, new Map([['o', notCounted], ['a', notCounted]]), binaryOf)).toEqual([]);
  });

  it('R5. an ACP run is not counted again', () => {
    const tasks = [task('r', 'gemini', { acp: { inputTokens: M, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, costUSD: 1 } })];

    expect(terminalTaskUsage(tasks, new Map([['r', counted('m', 1)]]), binaryOf)).toEqual([]);
  });
});
