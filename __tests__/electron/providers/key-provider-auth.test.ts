import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * How a key provider's key reaches Claude Code, for every key provider in the registry (2.0.4).
 *
 * Each of these was measured on claude 2.1.302, the version Tars runs, in a throwaway HOME against a stand-in of the
 * vendor that logs which credential each request carries (dbe-key-providers-1810/measure-2.1.302). The ways it fails:
 *
 * 1. The key handed over as ANTHROPIC_API_KEY. An interactive Claude Code asks before it uses an API key it finds in
 *    its environment ("Detected a custom API key in your environment. Do you want to use this API key?", No
 *    preselected), and nothing answers that in an agent's terminal: no key-provider agent ever started by itself
 *    (17/10). The first Enter typed into that terminal, Tars's own included, answers No, and the key is then refused
 *    for good in that folder's .claude.json. With a subscription signed in, the session went on with its OAuth
 *    token, sent to the vendor's URL.
 * 2. ANTHROPIC_API_KEY left to what Tars inherited while the key goes elsewhere: an Anthropic key the user's shell
 *    exports brings the question back, about itself, and would go out as `x-api-key` to a vendor it has nothing to
 *    do with.
 * 3. One provider forgotten as the registry grows, or one of a provider's two paths (its own key, or the OpenRouter
 *    fallback) left on the old variable.
 * 4. The question made to go away by approving the key in .claude.json: Claude Code keeps the key's last 20
 *    characters there, and in every backup it makes of the file. ANTHROPIC_AUTH_TOKEN is never asked about and
 *    leaves nothing on disk (measured: no file of the HOME holds the key, or its end).
 * 5. A provider that goes through Tars's bridge (Venice, a custom OpenAI endpoint) on the old variable, or its
 *    Bearer refused by the bridge (openai-bridge.test.ts). The last case reads every provider's source.
 * 6. (2.1.3) A key pasted in Settings that no provider reads: MiMo's, Qwen's, NVIDIA's and Nous's were kept and never
 *    used, and their agents went through OpenRouter or did not start at all. Or OpenRouter's key, set too, wins over it.
 * 7. (2.1.3) A key goes to another service than its own: MiMo's to another address than Xiaomi's, or Qwen's, NVIDIA's
 *    and Nous's, which speak no Anthropic, put in the terminal instead of staying in the bridge.
 */

import { getAllProviders } from '../../../electron/providers';
import { getBridgeToken } from '../../../electron/services/bridge-token';
import { OPENAI_BRIDGE_PORT } from '../../../electron/constants';
import type { AppSettings } from '../../../electron/types';

const KEYS = {
  deepSeekApiKey: 'sk-deepseek-0000000000000000000001',
  moonshotApiKey: 'sk-moonshot-000000000000000000002',
  zhipuApiKey: 'zhipu.0000000000000000000000000003',
  minimaxApiKey: 'eyJminimax.00000000000000000000004',
  ollamaCloudApiKey: 'ollama-cloud-0000000000000000005',
  openRouterApiKey: 'sk-or-v1-000000000000000000000006',
  mimoApiKey: 'sk-mimo-0000000000000000000000007',
  qwenApiKey: 'sk-qwen-0000000000000000000000008',
  nvidiaApiKey: 'nvapi-0000000000000000000000000009',
  nousPortalApiKey: 'sk-nous-000000000000000000000010',
};
const SHELL_KEY = 'sk-ant-api03-from-the-users-shell-0000';

/** Which key each provider must hand over when every key is set: its own, or OpenRouter's when it has none. */
const OWN_KEY: Record<string, string> = {
  deepseek: KEYS.deepSeekApiKey,
  moonshot: KEYS.moonshotApiKey,
  zhipu: KEYS.zhipuApiKey,
  minimax: KEYS.minimaxApiKey,
  'ollama-cloud': KEYS.ollamaCloudApiKey,
  openrouter: KEYS.openRouterApiKey,
  mimo: KEYS.mimoApiKey,
  // A local server that wants the header and reads nothing in it (docs.ollama.com, Claude Code).
  ollama: 'ollama-local',
};
/** Through Tars's bridge: the bridge's own token, whatever the vendor's key. */
const BRIDGED = ['venice', 'custom-openai', 'qwen', 'nvidia', 'nous-portal'];
/** Those of the bridge that have a key of their own and the OpenRouter fallback: its field, and its path on the bridge. */
const BRIDGED_KEYS: Record<string, { field: keyof typeof KEYS; path: string }> = {
  qwen: { field: 'qwenApiKey', path: 'qwen' },
  nvidia: { field: 'nvidiaApiKey', path: 'nvidia' },
  'nous-portal': { field: 'nousPortalApiKey', path: 'nous' },
};
/** Providers with a key of their own and the OpenRouter fallback. */
const FALLS_BACK = ['deepseek', 'moonshot', 'zhipu', 'minimax', 'mimo', ...Object.keys(BRIDGED_KEYS)];

/** Every provider that runs the claude binary against another vendor: what the registry holds today, and tomorrow. */
const keyProviders = () => getAllProviders().filter(p => p.binaryName === 'claude' && p.id !== 'claude');

/** What a key provider's CLI starts with: what Tars inherited, then what the provider sets (agent-manager.ts). */
const launchEnv = (vars: Record<string, string>) => ({ ANTHROPIC_API_KEY: SHELL_KEY, ...vars });

describe('a key provider hands its key to Claude Code', () => {
  it('as ANTHROPIC_AUTH_TOKEN, with ANTHROPIC_API_KEY blank, on every key provider of the registry', () => {
    const providers = keyProviders();
    expect(providers.length, 'the registry lost its key providers').toBeGreaterThanOrEqual(13);
    for (const provider of providers.filter(p => !BRIDGED.includes(p.id))) {
      expect(OWN_KEY[provider.id], `no expectation for "${provider.id}": say which key it hands over`).toBeDefined();
      const env = launchEnv(provider.getPtyEnvVars('a1', '/tmp/project', [], { ...KEYS } as AppSettings));
      expect(env.ANTHROPIC_BASE_URL, `${provider.id} points the CLI nowhere`).toBeTruthy();
      expect(env.ANTHROPIC_AUTH_TOKEN, `${provider.id} does not hand its key over as the auth token`).toBe(OWN_KEY[provider.id]);
      expect(env.ANTHROPIC_API_KEY, `${provider.id} leaves an API key for Claude Code to ask about`).toBe('');
    }
  });

  it('on the OpenRouter fallback too', () => {
    for (const id of FALLS_BACK) {
      const provider = keyProviders().find(p => p.id === id)!;
      const env = launchEnv(provider.getPtyEnvVars('a1', '/tmp/project', [], { openRouterApiKey: KEYS.openRouterApiKey } as AppSettings));
      expect(env.ANTHROPIC_BASE_URL, id).toContain('openrouter.ai');
      expect(env.ANTHROPIC_AUTH_TOKEN, id).toBe(KEYS.openRouterApiKey);
      expect(env.ANTHROPIC_API_KEY, id).toBe('');
    }
  });

  it("MiMo's own key goes to Xiaomi's own address, with its models named, OpenRouter's key set or not", () => {
    const mimo = keyProviders().find(p => p.id === 'mimo')!;
    for (const settings of [KEYS, { mimoApiKey: KEYS.mimoApiKey }]) {
      const env = mimo.getPtyEnvVars('a1', '/tmp/project', [], { ...settings } as AppSettings);
      expect(env.ANTHROPIC_BASE_URL).toBe('https://api.xiaomimimo.com/anthropic');
      expect(env.ANTHROPIC_AUTH_TOKEN).toBe(KEYS.mimoApiKey);
      // Its page for Claude Code sets the four: left out, Claude Code's own side calls name a Claude model there.
      for (const name of ['ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL']) {
        expect(env[name], name).toBe('mimo-v2.6-pro');
      }
      expect(JSON.stringify(env)).not.toContain(KEYS.openRouterApiKey);
    }
  });

  it("Qwen's, NVIDIA's and Nous's own keys stay in the bridge: the terminal gets the bridge's token and address", () => {
    for (const [id, { field, path: segment }] of Object.entries(BRIDGED_KEYS)) {
      const provider = keyProviders().find(p => p.id === id)!;
      for (const settings of [KEYS, { [field]: KEYS[field] }]) {
        const env = launchEnv(provider.getPtyEnvVars('a1', '/tmp/project', [], { ...settings } as AppSettings));
        expect(env.ANTHROPIC_BASE_URL, id).toBe(`http://127.0.0.1:${OPENAI_BRIDGE_PORT}/${segment}`);
        expect(env.ANTHROPIC_AUTH_TOKEN, id).toBe(getBridgeToken());
        expect(env.ANTHROPIC_API_KEY, id).toBe('');
        for (const key of Object.values(KEYS)) expect(JSON.stringify(env), `${id} hands a vendor's key to its terminal`).not.toContain(key);
      }
    }
  });

  it('nowhere when no key is set', () => {
    for (const id of FALLS_BACK) {
      const env = keyProviders().find(p => p.id === id)!.getPtyEnvVars('a1', '/tmp/project', [], {} as AppSettings);
      expect(env.ANTHROPIC_BASE_URL, id).toBeUndefined();
      expect(env.ANTHROPIC_AUTH_TOKEN, id).toBeUndefined();
    }
  });

  it('never as ANTHROPIC_API_KEY, the providers of the bridge included', () => {
    const dir = path.resolve(__dirname, '../../../electron/providers');
    for (const id of [...BRIDGED, ...Object.keys(OWN_KEY)]) {
      const source = fs.readFileSync(path.join(dir, `${id}-provider.ts`), 'utf8');
      const start = source.indexOf('getPtyEnvVars(');
      expect(start, `${id}-provider.ts has no getPtyEnvVars`).toBeGreaterThan(0);
      const body = source.slice(start, source.indexOf('\n  }\n', start));
      expect(body, `${id}-provider.ts hands its CLI an API key to ask about`).not.toMatch(/ANTHROPIC_API_KEY\s*[=:]\s*(?!'')/);
      expect(body, `${id}-provider.ts sets the vendor's variables itself, not through keyProviderEnv`).toContain('keyProviderEnv(');
    }
  });
});
