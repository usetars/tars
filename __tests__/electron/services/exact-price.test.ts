import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { priceFor, resetCatalogCache } from '../../../electron/services/model-catalog';
import { computeTranscriptUsage, clearTranscriptUsageCache, knownPricingFor } from '../../../electron/services/transcript-usage';
import { readTaskCosts, clearTaskCostCache } from '../../../electron/services/task-cost';
import { setLiveTaskLedger, type TaskLedger, type TaskRecord } from '../../../electron/services/task-ledger';
import { priceUsage } from '../../../electron/services/bot-core';
import { DATA_DIR } from '../../../electron/constants';

/**
 * A price is the exact model's, or there is none (BAC-1059). `priceFor` took the longest prefix in either direction,
 * with no separator and no least length, one catalogue section after the other, then a Claude family's rate for any
 * name holding its word: a model with no known price was shown, and recorded, at the cost of another one.
 *
 * How it can fail, written before the code (the prices are models.dev's on 2026-12-21; the first five are the table of
 * the audit of #1017):
 * E1. `deepseek-v4-flash-lite`, which nobody lists, takes `deepseek-v4-flash`'s price.
 * E2. `glm-5-local`, a model of the user's own, takes `glm-5`'s.
 * E3. `glm-5` takes `glm-5.3-prime`'s, listed by a provider looked at before the one that lists `glm-5` itself.
 * E4. `gpt-5` takes `gpt-5.6`'s: the id asked is the prefix of the one listed.
 * E5. `mistral` takes that of a longer id of another vendor.
 * E6. A dated id stops being priced: `claude-haiku-4-5-20251001`, `gpt-5.6-2026-11-02`, Vertex's `@20260901`, Bedrock's
 *     `us.anthropic.claude-opus-5-20260901-v1:0`, Claude Code's `[1m]`; or an id the catalogue lists in another case.
 * E7. What is left after the prefix only looks like a date: `-0731` (a build with a price of its own), `-20269901`.
 * E8. The agent's own provider is not asked first, or another provider's exact id is passed over for a neighbour's.
 * E9. A provider's free offer (0 and 0) prices the same model run elsewhere at $0.
 * E10. A name that holds "opus" or "sonnet" and is not a Claude model takes Claude's rate.
 * E11. A Claude model takes its family's rate: Haiku 5.5 is $0.10 a million in, Haiku 4.5 $1. One the catalogue does not
 *      list, and Tars does not know, has no price; one Tars knows keeps its own with no catalogue at all (offline).
 * E12. A model on the user's own server (Ollama, a local model, a custom endpoint) takes the public price of its name.
 * E13. The same for an agent on an inference endpoint: in its tasks, and in Claude Code's transcripts on the Usage page,
 *      its subagents' included. Another session on the same model, with no endpoint, keeps its price.
 * E14. The Usage page keeps a price worked out before the ledger said the session ran on an endpoint.
 * E15. The bots' `usage` prices a model with no known price as Sonnet, or says nothing of it.
 */

const M = 1_000_000;
const T0 = Date.UTC(2026, 11, 21, 6, 0, 0);
const CATALOG = path.join(DATA_DIR, 'model-catalog.json');
let home: string;
let savedConfigDir: string | undefined;

const model = (id: string, input: number, output: number) => ({ [id]: { id, name: id, cost: { input, output } } });

function catalogue(): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(CATALOG, JSON.stringify({
    anthropic: { models: { ...model('claude-opus-5', 5, 25), ...model('claude-haiku-4-5', 1, 5), ...model('claude-haiku-5-5', 0.1, 0.5) } },
    openai: { models: model('gpt-5.6', 5, 30) },
    openrouter: { models: model('mistralai/ministral-3b-2512', 0.1, 0.1) },
    deepseek: { models: model('deepseek-v4-flash', 0.15, 0.6) },
    alibaba: { models: { ...model('glm-5.3-prime', 2.8, 8.8), ...model('kimi-k3', 3.5, 16), ...model('mistral-large-9', 2, 6) } },
    moonshotai: { models: model('kimi-k3', 3, 15) },
    zai: { models: model('glm-5', 1, 3.2) },
    minimax: { models: model('MiniMax-M4', 0.3, 1.2) },
    nvidia: { models: model('nemotron-9', 0, 0) },
  }));
  resetCatalogCache();
}

function task(over: Partial<TaskRecord> & { endpointId?: string }): TaskRecord {
  return {
    id: 'task-a', agentId: 'worker-1', projectPath: '/work/tars', worktreePath: null, provider: 'claude', model: null,
    accountId: null, source: 'agent', requesterAgentId: null, parentTaskId: null, text: 'build it',
    startedAt: T0, endedAt: T0 + 60_000, lastAt: T0 + 60_000, outcome: 'completed', turns: 1, sessionIds: ['sess-1'],
    ...over,
  } as TaskRecord;
}

/** One reply of a million tokens in, in Claude Code's transcript of a session or of one of its subagents. */
function reply(file: string, id: string, modelId: string): void {
  const full = path.join(home, '.claude', 'projects', '-work-tars', file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, JSON.stringify({
    type: 'assistant', requestId: `req_${id}`, timestamp: new Date(T0 + 5_000).toISOString(),
    message: { id, model: modelId, usage: { input_tokens: M, output_tokens: 0 } },
  }) + '\n');
}

const ledgerOf = (tasks: TaskRecord[]) => setLiveTaskLedger({ tasks: () => tasks } as unknown as TaskLedger);

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-exact-price-'));
  savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
  delete process.env.CLAUDE_CONFIG_DIR;
  catalogue();
  clearTaskCostCache();
  clearTranscriptUsageCache();
});

afterEach(() => {
  setLiveTaskLedger(null);
  if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
  fs.rmSync(CATALOG, { force: true });
  fs.rmSync(home, { recursive: true, force: true });
  resetCatalogCache();
  clearTranscriptUsageCache();
});

describe('a price is the exact model\'s, or none', () => {
  it.each([
    ['E1', 'deepseek-v4-flash-lite', 'deepseek'],
    ['E2', 'glm-5-local', 'zhipu'],
    ['E4', 'gpt-5', 'codex'],
    ['E5', 'mistral', 'openrouter'],
    ['E7', 'deepseek-v4-flash-0731', 'deepseek'],
    ['E7', 'gpt-5.6-20269901', 'codex'],
    ['E7', 'kimi-k3-mini', 'moonshot'],
  ])('%s. %s has no price', (_case, id, provider) => {
    expect(priceFor(id, provider)).toBeNull();
    expect(priceFor(id, 'claude')).toBeNull();
    expect(priceFor(id)).toBeNull();
  });

  it('E3. glm-5 takes its own price, not that of a longer name listed before it', () => {
    for (const provider of ['claude', 'qwen', 'zhipu', undefined]) expect(priceFor('glm-5', provider)?.input, String(provider)).toBe(1);
  });

  it.each([
    ['claude-haiku-4-5-20251001', 'claude', 1],
    ['gpt-5.6-2026-11-02', 'codex', 5],
    ['claude-opus-5@20260901', 'claude', 5],
    ['us.anthropic.claude-opus-5-20260901-v1:0', 'claude', 5],
    ['anthropic/claude-opus-5', 'claude', 5],
    ['claude-opus-5[1m]', 'claude', 5],
    ['claude-opus-5-20260901[1m]', 'claude', 5],
    ['minimax-m4', 'minimax', 0.3],
    ['DeepSeek-V4-Flash', 'deepseek', 0.15],
  ])('E6. %s keeps its price', (id, provider, input) => {
    expect(priceFor(id, provider)?.input).toBe(input);
  });

  it('E8. the agent\'s own provider first, then who else lists the exact id, its maker before a reseller', () => {
    expect(priceFor('kimi-k3', 'qwen')?.input).toBe(3.5);
    expect(priceFor('kimi-k3', 'moonshot')?.input).toBe(3);
    expect(priceFor('kimi-k3', 'claude')?.input).toBe(3);
    expect(priceFor('glm-5', 'qwen')?.input).toBe(1);
  });

  it('E9. a free offer is its provider\'s own, never the price elsewhere', () => {
    expect(priceFor('nemotron-9', 'nvidia')).toMatchObject({ input: 0, output: 0 });
    expect(priceFor('nemotron-9', 'claude')).toBeNull();
  });

  it.each(['my-opus-distill', 'qwen3-claude-opus-5-distill', 'claude-opus-5-distill', 'sonnet-writer-7b', 'octopus-2'])('E10. %s is no Claude model, and has no price', (id) => {
    expect(priceFor(id, 'claude')).toBeNull();
    expect(knownPricingFor(id)).toBeNull();
  });

  it('E11. a Claude model takes its own rate, never its family\'s', () => {
    expect(knownPricingFor('claude-haiku-5-5')?.input).toBe(0.1);
    expect(knownPricingFor('claude-haiku-9-9')).toBeNull();
    expect(knownPricingFor('claude-opus-9-20271201')).toBeNull();
  });

  it('E11. with no catalogue at all, the Claude models Tars knows keep their own price, and it is never 0', () => {
    fs.rmSync(CATALOG);
    resetCatalogCache();
    expect(knownPricingFor('claude-opus-5')).toMatchObject({ input: 5, output: 25, cacheRead: 0.5, cache5m: 6.25, cache1h: 10 });
    expect(knownPricingFor('claude-haiku-4-5-20251001')?.input).toBe(1);
    expect(knownPricingFor('claude-haiku-5-5')?.input).toBe(0.1);
    expect(knownPricingFor('claude-opus-4-1-20250805')?.input).toBe(15);
    expect(knownPricingFor('claude-haiku-9-9')).toBeNull();
  });
});

describe('a model on a server of the user\'s own has no public price', () => {
  it.each(['ollama', 'local', 'custom-openai'])('E12. through the provider %s', (provider) => {
    expect(priceFor('glm-5', provider)).toBeNull();
    expect(priceFor('claude-opus-5', provider)).toBeNull();
  });

  it('E12. in a task of theirs: tokens counted, cost unknown', async () => {
    reply('sess-1.jsonl', 'm1', 'glm-5');

    const cost = (await readTaskCosts([task({ provider: 'ollama' })], { homeDir: home })).get('task-a')!;

    expect(cost.tokens?.input).toBe(M);
    expect(cost.costUSD).toBeNull();
  });

  it('E13. in a task on an inference endpoint: tokens counted, cost unknown; the same model with none keeps its price', async () => {
    reply('sess-1.jsonl', 'm1', 'deepseek-v4-flash');
    reply('sess-2.jsonl', 'm2', 'deepseek-v4-flash');

    const costs = await readTaskCosts([task({ endpointId: 'ep-1' }), task({ id: 'task-b', sessionIds: ['sess-2'], provider: 'deepseek' })], { homeDir: home });

    expect(costs.get('task-a')).toMatchObject({ costUSD: null, byModel: {}, tokens: { input: M } });
    expect(costs.get('task-b')!.costUSD).toBeCloseTo(0.15, 9);
  });

  it('E13. on the Usage page, its subagents\' replies included', async () => {
    reply('sess-1.jsonl', 'm1', 'deepseek-v4-flash');
    reply('sess-1/subagents/agent-x.jsonl', 'm2', 'deepseek-v4-flash');
    reply('sess-2.jsonl', 'm3', 'kimi-k3');
    ledgerOf([task({ endpointId: 'ep-1' }), task({ id: 'task-b', sessionIds: ['sess-2'], provider: 'moonshot' })]);

    const usage = await computeTranscriptUsage(home);

    expect(usage.modelUsage['deepseek-v4-flash']).toMatchObject({ inputTokens: 2 * M, costUSD: 0 });
    expect(usage.modelUsage['kimi-k3'].costUSD).toBeCloseTo(3, 9);
    expect(usage.unpricedModels).toEqual(['deepseek-v4-flash']);
  });

  it('E14. the page works its price out again once the ledger says so, though no transcript moved', async () => {
    reply('sess-1.jsonl', 'm1', 'deepseek-v4-flash');
    expect((await computeTranscriptUsage(home)).modelUsage['deepseek-v4-flash'].costUSD).toBeCloseTo(0.15, 9);
    ledgerOf([task({ endpointId: 'ep-1' })]);

    const real = Date.now;
    const at = real();
    Date.now = () => at + 61_000;
    try {
      expect((await computeTranscriptUsage(home)).unpricedModels).toEqual(['deepseek-v4-flash']);
    } finally {
      Date.now = real;
    }
  });
});

describe('what the bots answer to usage', () => {
  it('E15. a model with no known price is said unknown, and adds nothing at Sonnet\'s rate', () => {
    const usage = priceUsage({ modelUsage: { 'claude-opus-5': { inputTokens: M }, 'glm-5-local': { inputTokens: M } } });

    expect(usage.cost).toBeCloseTo(5, 9);
    expect(usage.costText).toBe('≥ $5.00');
    expect(usage.byModel.map((m) => m.costText)).toEqual(['$5.00', 'unknown']);
  });

  it('E15. the cost the Usage page worked out is the one said, unknown on an endpoint included', () => {
    const usage = priceUsage({ modelUsage: { 'deepseek-v4-flash': { inputTokens: M, costUSD: 0 } }, unpricedModels: ['deepseek-v4-flash'] });

    expect(usage.costText).toBe('unknown');
  });
});
