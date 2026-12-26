import { describe, it, expect, beforeEach } from 'vitest';
import * as fs from 'node:fs';

/**
 * An agent that ran on MiMo, Qwen, NVIDIA or Nous before 2.1.3 went through OpenRouter, its own service's key stored
 * and read by nothing. 2.1.3 reads that key: such an agent keeps the way and the model it had, since a running agent
 * does not change service unless the person decides it. The person decides by pasting the service's key.
 *
 * How it fails, written before the code (2026-12-26):
 * R1. At the first start of 2.1.3 an agent that ran through OpenRouter is moved to the vendor's own address.
 * R2. Its model is asked for under another name than before: bare, or the one that replaced a withdrawn one.
 * R3. An agent created since, or one that had no OpenRouter key to run on, does not use the key pasted for its service.
 * R4. It never leaves OpenRouter: not when the person pastes its service's key, nor when OpenRouter's is cleared.
 * R5. Pasting one service's key moves another service's agents.
 * R6. The record is made again at a later start, and holds back agents created since.
 * R7. An agent given another service keeps the mark of the one it had.
 * R8. The record does not outlive a restart, or it breaks the settings: what 2.1.2 reads must stay as it was.
 */

import { APP_SETTINGS_FILE, DATA_DIR, PRIVATE_DIR } from '../../../electron/constants';
import { getProvider } from '../../../electron/providers';
import { keepOnOpenRouter } from '../../../electron/services/own-key-route';
import { loadSettingsWithSecrets, saveSettingsSplit, setSecret } from '../../../electron/services/settings-secrets';
import type { AgentProvider, AppSettings } from '../../../electron/types';

const KEYS = { openRouterApiKey: 'k-router', mimoApiKey: 'k-mimo', qwenApiKey: 'k-qwen', nvidiaApiKey: 'k-nvidia', nousPortalApiKey: 'k-nous', deepSeekApiKey: 'k-deepseek' };
const FOUR = [
  ['mimo', 'mimoApiKey', 'xiaomi/mimo-v2-pro', 'mimo-v2.6-pro'],
  ['qwen', 'qwenApiKey', 'qwen/qwq-32b', 'qwq-32b'],
  ['nvidia', 'nvidiaApiKey', 'nvidia/llama-3.1-nemotron-70b-instruct', 'nvidia/llama-3.1-nemotron-70b-instruct'],
  ['nous-portal', 'nousPortalApiKey', 'nous/hermes-3-llama-3.1-70b', 'nous/hermes-3-llama-3.1-70b'],
] as const;
const settings = (over: object = {}) => ({ ...KEYS, ...over }) as unknown as AppSettings;
const agents = FOUR.map(([provider]) => ({ id: `old-${provider}`, provider }));
/** What the first start of 2.1.3 leaves, saved as main.ts saves it. */
const started = (s: AppSettings = settings(), fleet: { id: string; provider?: AgentProvider }[] = agents) => {
  const next = keepOnOpenRouter(s, fleet) ?? s;
  saveSettingsSplit(next);
  return next;
};
const address = (provider: AgentProvider, id: string, s: AppSettings) => getProvider(provider).getPtyEnvVars(id, '/p', [], s).ANTHROPIC_BASE_URL;
/** The model named on the command line, which is built from the settings on disk. */
const model = (provider: AgentProvider, agentId: string, name: string) =>
  /--model '([^']+)'/.exec(getProvider(provider).buildInteractiveCommand({ agentId, binaryPath: '/bin/claude', prompt: 'hi', model: name }))?.[1];

beforeEach(() => {
  for (const dir of [DATA_DIR, PRIVATE_DIR]) {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
  }
});

describe.each(FOUR)('%s', (provider, key, name, own) => {
  it('R1, R2. an agent of before keeps OpenRouter and its model as written', () => {
    const s = started();
    expect(address(provider, `old-${provider}`, s)).toBe('https://openrouter.ai/api');
    expect(model(provider, `old-${provider}`, name)).toBe(name);
  });

  it('R3. a new agent, and one that had no OpenRouter key, run on the key pasted for the service', () => {
    const s = started();
    expect(address(provider, 'new', s)).not.toContain('openrouter');
    expect(model(provider, 'new', name)).toBe(own);
    const alone = started({ [key]: 'k-own' } as unknown as AppSettings);
    expect(address(provider, `old-${provider}`, alone)).not.toContain('openrouter');
    expect(model(provider, `old-${provider}`, name)).toBe(own);
  });

  it("R4, R5. pasting its service's key moves it, and no other service's agents", () => {
    const r = setSecret(started(), key, 'k-again');
    if (!r.ok) throw new Error(r.error);
    saveSettingsSplit(r.settings);
    expect(address(provider, `old-${provider}`, r.settings)).not.toContain('openrouter');
    expect(model(provider, `old-${provider}`, name)).toBe(own);
    for (const [other] of FOUR.filter(([id]) => id !== provider)) expect(address(other, `old-${other}`, r.settings), other).toBe('https://openrouter.ai/api');
  });

  it("R4. with OpenRouter's key cleared, it runs on its own", () => {
    const r = setSecret(started(), 'openRouterApiKey', null);
    if (!r.ok) throw new Error(r.error);
    expect(address(provider, `old-${provider}`, r.settings)).not.toContain('openrouter');
  });
});

describe('the record', () => {
  it('R6. is made once, empty when nobody is concerned', () => {
    const first = started(settings(), []);
    expect(first.keptOnOpenRouter).toEqual({});
    expect(keepOnOpenRouter(first, agents)).toBeNull();
  });

  it('R7. names the service, so an agent given another one is not held', () => {
    const s = started(settings(), [{ id: 'a', provider: 'mimo' }, { id: 'b', provider: 'deepseek' }, { id: 'c' }]);
    expect(s.keptOnOpenRouter).toEqual({ a: 'mimo' });
    expect(address('qwen', 'a', s)).not.toContain('openrouter');
    expect(address('deepseek', 'b', s)).toBe('https://api.deepseek.com/anthropic');
  });

  it('R8. is one more field of app-settings.json, read back, with no key beside it', () => {
    started(settings({ mimoEnabled: true, slackEnabled: false }));
    const plain = JSON.parse(fs.readFileSync(APP_SETTINGS_FILE, 'utf8')) as object;
    expect(plain).toEqual({ mimoEnabled: true, slackEnabled: false, keptOnOpenRouter: Object.fromEntries(FOUR.map(([id]) => [`old-${id}`, id])) });
    expect(loadSettingsWithSecrets()).toMatchObject({ ...KEYS, ...plain });
  });
});
