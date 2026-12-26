import { describe, it, expect, beforeEach, vi } from 'vitest';
import served from '../fixtures/served-models-2612.json';

/**
 * The model New agent puts on a provider the moment it is picked (`defaultModel`, src/lib/providers.ts) is one its
 * service still serves (2.1.3). Nine of them were not on 2026-12-26: a key pasted, an agent made on the default, and
 * the service refused every request. No network here: the lists were read that day (served-models-2612.json).
 *
 * How it fails, written before the code (2026-12-26):
 * D1. A default its own service no longer serves, under the name that service takes, which is the one Tars sends.
 * D2. A default OpenRouter does not know, for a provider that goes through it when it has no key of its own.
 * D3. A default missing from the provider's own list, in the window or in the engine: the picker shows an empty
 *     model, and an agent moved to that provider loses it (core/agent-update.ts, modelAfterMove).
 * D4. A new provider, or a changed default, that nobody checked: each one is served, or named below with the reason.
 * D5. An agent that has a model already loses its name in the list, or the model itself: the old rows stay.
 */

const disk = vi.hoisted(() => ({ settings: {} as Record<string, unknown> }));
vi.mock('../../electron/providers/cli-provider', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../electron/providers/cli-provider')>()),
  readAppSettingsFromDisk: () => disk.settings,
}));

import { PROVIDER_REGISTRY } from '../../src/lib/providers';
import { getProvider } from '../../electron/providers';

const SERVICES: Record<string, { list: string; models: string[] }> = served.services;
/** The key each provider reads first, when it has one of its own beside OpenRouter's. */
const OWN_KEY: Record<string, string> = {
  deepseek: 'deepSeekApiKey', moonshot: 'moonshotApiKey', mimo: 'mimoApiKey', qwen: 'qwenApiKey', zhipu: 'zhipuApiKey',
  minimax: 'minimaxApiKey', nvidia: 'nvidiaApiKey', 'nous-portal': 'nousPortalApiKey',
};
/** Not a service's to list, and why. */
const NOT_LISTED: Record<string, string> = {
  codex: "the account's own list, which codex writes; Tars's floor is what it listed",
  grok: "the CLI's own list, `grok models`, which the engine holds (D3)",
  ollama: "what the person has on their computer",
  gemini: 'retired: takes no new agent',
  'custom-openai': 'retired: takes no new agent',
};

/** The model the claude binary is started with for this one: what the service is asked for. */
const sent = (id: string, model: string) =>
  /--model '([^']+)'/.exec(getProvider(id as never).buildInteractiveCommand({ binaryPath: '/bin/claude', prompt: 'hi', model }))?.[1];

const named = PROVIDER_REGISTRY.filter(p => p.defaultModel !== 'default' && p.defaultModel !== '');

beforeEach(() => { disk.settings = {}; });

describe('the model a new agent starts on', () => {
  it('D4. every default is checked below, or its provider says why it is not', () => {
    for (const p of named) {
      expect(p.id === 'openrouter' || p.id in SERVICES || p.id in NOT_LISTED, `${p.id}: read ${p.defaultModel} in its service's public list, then add it to the fixture`).toBe(true);
    }
  });

  it.each(named.filter(p => p.id in SERVICES).map(p => [p.id, p.defaultModel]))('D1. %s: %s is served, under the name its service takes', (id, model) => {
    disk.settings = OWN_KEY[id] ? { [OWN_KEY[id]]: 'k-own' } : {};
    expect(SERVICES[id].models, SERVICES[id].list).toContain(sent(id, model));
  });

  it.each(named.filter(p => p.id === 'openrouter' || p.id in OWN_KEY).map(p => [p.id, p.defaultModel]))('D2. %s: %s is known to OpenRouter', (id, model) => {
    disk.settings = { openRouterApiKey: 'k-router' };
    expect(served.openrouter.models, served.openrouter.list).toContain(sent(id, model));
  });

  it.each(named.filter(p => !p.retired).map(p => [p.id, p] as const))("D3. %s: its default is in its own list, the window's and the engine's", (id, p) => {
    expect(p.models.map(m => m.id)).toContain(p.defaultModel);
    // Ollama's engine list and Codex's are read from the computer, not held.
    if (id !== 'ollama' && id !== 'codex') expect(getProvider(id).getModels().map(m => m.id)).toContain(p.defaultModel);
  });
});

describe('an agent that has a model already', () => {
  it.each([
    ['openrouter', 'deepseek/deepseek-r1'], ['deepseek', 'deepseek/deepseek-r1'], ['moonshot', 'moonshotai/kimi-k2'],
    ['mimo', 'xiaomi/mimo-v2-pro'], ['qwen', 'qwen/qwq-32b'], ['zhipu', 'zhipuai/glm-4.6'], ['minimax', 'minimax/minimax-m2'],
    ['nvidia', 'nvidia/llama-3.1-nemotron-ultra-253b-v1'], ['nous-portal', 'nous/hermes-3-llama-3.1-405b'], ['grok', 'grok-composer-2.5-fast'],
  ])('D5. %s: %s, the default until 2.1.2, is still named', (id, model) => {
    expect(PROVIDER_REGISTRY.find(p => p.id === id)!.models.map(m => m.id)).toContain(model);
  });
});
