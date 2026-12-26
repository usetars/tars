import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * The model's name each address takes (2.1.3). MiMo and Qwen are reached at their own address with their own key, and
 * through OpenRouter without one; the two write the same model differently (`mimo-v2.6-pro`, `xiaomi/mimo-v2.6-pro`),
 * and the picker offers the vendor's own names while Tars's own list holds OpenRouter's.
 *
 * How it fails, written before the code (2026-12-26):
 * V1. A vendor's own address is asked for OpenRouter's name of a model, which it refuses.
 * V2. OpenRouter is asked for the vendor's bare name, which it refuses.
 * V3. An agent on a MiMo model Xiaomi withdrew is refused, where Xiaomi says which model takes its place; or the
 *     agent's own record is changed for it.
 * V4. A name that is another vendor's loses its prefix: `ZHIPU/GLM-5.3` is that model's whole name at Alibaba, and
 *     every name NVIDIA and Nous serve is `vendor/model`.
 * V5. MiniMax's new default goes to its own address in OpenRouter's lower case, which it does not list.
 * V6. A one-shot command names it another way than an agent's terminal.
 */

const disk = vi.hoisted(() => ({ settings: {} as Record<string, unknown> }));
vi.mock('../../../electron/providers/cli-provider', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../electron/providers/cli-provider')>()),
  readAppSettingsFromDisk: () => disk.settings,
}));

import { getProvider } from '../../../electron/providers';
import type { AgentProvider } from '../../../electron/types';

/** The name after --model, for an agent's terminal and for a one-shot, which must agree (V6). */
function named(provider: AgentProvider, model: string): string | undefined {
  const p = getProvider(provider);
  const params = { binaryPath: '/bin/claude', prompt: 'hi', model };
  const terminal = /--model '([^']+)'/.exec(p.buildInteractiveCommand(params))?.[1];
  const oneShot = /--model (\S+)/.exec(p.buildOneShotCommand(params))?.[1];
  expect(oneShot, `${provider} names ${model} two ways`).toBe(terminal);
  return terminal;
}

beforeEach(() => { disk.settings = {}; });

describe("at the vendor's own address, with its own key", () => {
  it.each([
    ['mimo', 'mimoApiKey', 'xiaomi/mimo-v2.6-pro', 'mimo-v2.6-pro'],
    ['mimo', 'mimoApiKey', 'mimo-v2.6-flash', 'mimo-v2.6-flash'],
    ['qwen', 'qwenApiKey', 'qwen/qwen4-max', 'qwen4-max'],
    ['qwen', 'qwenApiKey', 'qwen4-max', 'qwen4-max'],
    ['minimax', 'minimaxApiKey', 'minimax/minimax-m4', 'MiniMax-M4'],
    ['zhipu', 'zhipuApiKey', 'z-ai/glm-4.6', 'glm-4.6'],
    ['zhipu', 'zhipuApiKey', 'zhipuai/glm-4.6', 'glm-4.6'],
  ] as const)('V1, V5. %s with %s: %s is asked for as %s', (provider, key, model, wanted) => {
    disk.settings = { [key]: 'k-own', openRouterApiKey: 'k-router' };
    expect(named(provider, model)).toBe(wanted);
  });

  it('V3. a MiMo model Xiaomi withdrew is asked for under the name its own page gives in its place', () => {
    disk.settings = { mimoApiKey: 'k-own' };
    expect(named('mimo', 'xiaomi/mimo-v2-pro')).toBe('mimo-v2.6-pro');
    expect(named('mimo', 'xiaomi/mimo-v2-flash')).toBe('mimo-v2.6-flash');
    expect(named('mimo', 'xiaomi/mimo-v2-omni')).toBe('mimo-v2.6-flash');
  });

  it("V4. another vendor's prefix stays, and NVIDIA's and Nous's names go as they are", () => {
    disk.settings = { qwenApiKey: 'k-own', nvidiaApiKey: 'k-own', nousPortalApiKey: 'k-own' };
    expect(named('qwen', 'ZHIPU/GLM-5.3')).toBe('ZHIPU/GLM-5.3');
    expect(named('nvidia', 'nvidia/nemotron-3-ultra-550b-a55b')).toBe('nvidia/nemotron-3-ultra-550b-a55b');
    expect(named('nvidia', 'qwen/qwen4-35b-a3b')).toBe('qwen/qwen4-35b-a3b');
    expect(named('nous-portal', 'deepseek/deepseek-v4-pro')).toBe('deepseek/deepseek-v4-pro');
  });
});

describe('through OpenRouter, with no key of their own', () => {
  it.each([
    ['mimo', 'mimo-v2.6-pro', 'xiaomi/mimo-v2.6-pro'],
    ['mimo', 'xiaomi/mimo-v2.6-pro', 'xiaomi/mimo-v2.6-pro'],
    ['mimo', 'xiaomi/mimo-v2-pro', 'xiaomi/mimo-v2-pro'],
    ['qwen', 'qwen4-max', 'qwen/qwen4-max'],
    ['qwen', 'qwen/qwq-32b', 'qwen/qwq-32b'],
  ] as const)('V2. %s: %s is asked for as %s', (provider, model, wanted) => {
    disk.settings = { openRouterApiKey: 'k-router' };
    expect(named(provider, model)).toBe(wanted);
  });
});
