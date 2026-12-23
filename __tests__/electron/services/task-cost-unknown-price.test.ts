import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { readTaskCosts, clearTaskCostCache } from '../../../electron/services/task-cost';
import { resetCatalogCache } from '../../../electron/services/model-catalog';
import { qwenTranscriptPath } from '../../../electron/services/qwen-code';
import { DATA_DIR } from '../../../electron/constants';
import type { TaskRecord } from '../../../electron/services/task-ledger';

/**
 * A task whose model has no known price: its tokens are shown, its cost is unknown (BAC-906 line 9, "un prix
 * inconnu s'écrit inconnu, jamais 0").
 *
 * How it can fail, written before the code:
 * P1. A Qwen Code task on a model the catalogue does not know is priced at Claude Sonnet's rate: Claude Code's
 *     reader falls back to Sonnet for any model it cannot price, and Qwen Code's replies go through it.
 * P2. The same for an API-key provider that runs the claude binary (Kimi, GLM, DeepSeek...): its replies are in
 *     Claude Code's transcript, under the provider's model id, and priced as Sonnet.
 * P3. A model the catalogue does know keeps its price: a Qwen model the catalogue lists, and a Claude model.
 * P4. A Claude model the catalogue has not loaded (offline, a first launch) keeps its own built-in price, as the Usage
 *     page prices it. One Tars does not know reads unknown: a family has no one rate, Haiku 5.5 is a tenth of Haiku
 *     4.5 (BAC-1059).
 * P5. One reply of an unknown model in a task makes the task's cost unknown, not the sum of the others.
 * P6. An opencode task on a model the opencode catalogue does not list, but another provider does, is priced at that
 *     other provider's rate instead of unknown.
 */

const T0 = Date.UTC(2026, 11, 17, 6, 0, 0);
let home: string;

function task(over: Partial<TaskRecord>): TaskRecord {
  return {
    id: 'task-a', agentId: 'worker-1', projectPath: '/work/tars', worktreePath: null, provider: 'claude', model: null,
    accountId: null, source: 'agent', requesterAgentId: 'orch-1', parentTaskId: null, text: 'build it',
    startedAt: T0, endedAt: T0 + 60_000, lastAt: T0 + 60_000, outcome: 'completed', turns: 1, sessionIds: ['sess-1'],
    ...over,
  };
}

/** A reply of Claude Code's transcript. */
function claudeReply(id: string, atMs: number, model: string, input: number, output: number) {
  return { type: 'assistant', requestId: `req_${id}`, timestamp: new Date(atMs).toISOString(), message: { id, model, usage: { input_tokens: input, output_tokens: output } } };
}

/** A reply of Qwen Code's chat, as 0.25.2 writes it. */
function qwenReply(uuid: string, atMs: number, model: string, prompt: number, output: number) {
  return { uuid, type: 'assistant', timestamp: new Date(atMs).toISOString(), model, message: { role: 'model', parts: [{ text: 'done' }] }, usageMetadata: { promptTokenCount: prompt, candidatesTokenCount: output, cachedContentTokenCount: 0, thoughtsTokenCount: 0 } };
}

function claudeTranscript(lines: unknown[]): void {
  const file = path.join(home, '.claude', 'projects', '-work-tars', 'sess-1.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}

function qwenChat(lines: unknown[]): void {
  const file = qwenTranscriptPath('/work/tars', 'sess-1', home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}

const M = 1_000_000;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-unknown-price-'));
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(path.join(DATA_DIR, 'model-catalog.json'), JSON.stringify({
    anthropic: { models: { 'claude-sonnet-5': { id: 'claude-sonnet-5', name: 'Claude Sonnet 5', cost: { input: 3, output: 15, cache_read: 0.3 } } } },
    alibaba: { models: { 'qwen3-coder-plus': { id: 'qwen3-coder-plus', name: 'Qwen3 Coder Plus', cost: { input: 1, output: 2, cache_read: 0.1 } } } },
  }));
  resetCatalogCache();
  clearTaskCostCache();
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

describe('a task whose model has no known price', () => {
  it('P1. Qwen Code on an unknown model: tokens counted, cost unknown, never Sonnet\'s', async () => {
    qwenChat([qwenReply('u1', T0 + 5_000, 'DeepSeek-V4.1-Flash-1214', M, M)]);

    const cost = (await readTaskCosts([task({ provider: 'qwen-code' })], { homeDir: home })).get('task-a')!;

    expect(cost.tokens).toEqual({ input: M, output: M, cacheRead: 0, cacheWrite: 0 });
    expect(cost.costUSD).toBeNull();
    expect(cost.byModel).toEqual({});
  });

  it('P2. a key provider through the claude binary on an unknown model: cost unknown', async () => {
    claudeTranscript([claudeReply('m1', T0 + 5_000, 'kimi-k3-preview', M, M)]);

    const cost = (await readTaskCosts([task({ provider: 'moonshot' })], { homeDir: home })).get('task-a')!;

    expect(cost.tokens).toEqual({ input: M, output: M, cacheRead: 0, cacheWrite: 0 });
    expect(cost.costUSD).toBeNull();
  });

  it('P3. a model the catalogue knows keeps its price', async () => {
    qwenChat([qwenReply('u1', T0 + 5_000, 'qwen3-coder-plus', M, M)]);

    const cost = (await readTaskCosts([task({ provider: 'qwen-code' })], { homeDir: home })).get('task-a')!;

    // 1 M in at $1, 1 M out at $2.
    expect(cost.costUSD).toBeCloseTo(3, 9);
  });

  it('P4. a Claude model the catalogue has not loaded keeps its own built-in price', async () => {
    fs.rmSync(path.join(DATA_DIR, 'model-catalog.json'));
    resetCatalogCache();
    claudeTranscript([claudeReply('m1', T0 + 5_000, 'claude-opus-4-5-20251101', M, 0)]);

    const cost = (await readTaskCosts([task({})], { homeDir: home })).get('task-a')!;

    expect(cost.costUSD).toBeCloseTo(5, 9);
  });

  it('P5. one reply of an unknown model makes the whole task\'s cost unknown', async () => {
    claudeTranscript([
      claudeReply('m1', T0 + 5_000, 'claude-sonnet-5', M, 0),
      claudeReply('m2', T0 + 6_000, 'glm-6-air', M, 0),
    ]);

    const cost = (await readTaskCosts([task({})], { homeDir: home })).get('task-a')!;

    expect(cost.tokens?.input).toBe(2 * M);
    expect(cost.costUSD).toBeNull();
    expect(cost.byModel).toEqual({ 'claude-sonnet-5': expect.closeTo(3, 9) });
  });

  it('P6. an opencode task on a model priced only by another provider: tokens counted, cost unknown', async () => {
    fs.writeFileSync(path.join(DATA_DIR, 'model-catalog.json'), JSON.stringify({
      opencode: { models: { 'another-model': { id: 'another-model', name: 'Another', cost: { input: 1, output: 2 } } } },
      openrouter: { models: { 'DeepSeek-V4.1-Flash-1214': { id: 'DeepSeek-V4.1-Flash-1214', name: 'DeepSeek V4.1 Flash', cost: { input: 0.5, output: 2 } } } },
    }));
    resetCatalogCache();

    const cost = (await readTaskCosts([task({
      provider: 'opencode',
      usageByModel: { 'DeepSeek-V4.1-Flash-1214': { input: M, output: M, cacheRead: 0, cacheWrite: 0 } },
      usageTurns: 1,
    })], { homeDir: home })).get('task-a')!;

    expect(cost.tokens).toEqual({ input: M, output: M, cacheRead: 0, cacheWrite: 0 });
    expect(cost.costUSD).toBeNull();
    expect(cost.byModel).toEqual({});
  });
});
