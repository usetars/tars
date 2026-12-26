import { describe, it, expect, beforeEach } from 'vitest';
import * as fs from 'node:fs';

/**
 * A key is enough (2.1.3): pasting a service's key turns its "Use ..." switch on, and clearing it turns it off. Until
 * then a person pasted a key, saw "a key is set", and found the service unusable in New agent.
 *
 * How it fails, written before the code (2026-12-26):
 * N1. A key set leaves its switch off, or a key cleared leaves it on; or one of the eleven services is forgotten.
 * N2. Another service's switch moves with it, or a switch that is not a service's (Slack's, SocialData's, Custom's,
 *     which needs an address and a model too).
 * N3. A switch the person turned off comes back on at the next start of Tars, or at any other save.
 * N4. A key pasted before 2.1.3, its switch never touched, stays unusable; or its switch is told apart from one
 *     turned off by the wrong sign: nothing stored is "never touched", false is a choice.
 * N5. At a start, a service with no key is turned on.
 * N6. The page's own copy keeps the old switch after secrets.set answers, so the switch it draws is wrong and the next
 *     click on it saves the opposite of what was meant.
 * N7. The window's list of switches parts from the engine's.
 * N8. A refused field, or a blank key, turns something on.
 * N9. (The second reader's L1.) A key with a line break inside is kept: it fits no request, and the error that says so
 *     quotes it.
 */

import { DATA_DIR, PRIVATE_DIR } from '../../../electron/constants';
import { KEY_SWITCHES, keepSecrets, loadSettingsWithSecrets, saveSettingsSplit, setSecret, switchOnUntouched } from '../../../electron/services/settings-secrets';
import { KEY_SWITCHES as WINDOW_SWITCHES, withSecretState } from '../../../src/lib/secret-settings';
import type { AppSettings } from '../../../electron/types';

const SERVICES = {
  openRouterApiKey: 'openRouterEnabled', deepSeekApiKey: 'deepSeekEnabled', mimoApiKey: 'mimoEnabled',
  moonshotApiKey: 'moonshotEnabled', qwenApiKey: 'qwenEnabled', zhipuApiKey: 'zhipuEnabled', minimaxApiKey: 'minimaxEnabled',
  nvidiaApiKey: 'nvidiaEnabled', nousPortalApiKey: 'nousPortalEnabled', veniceApiKey: 'veniceEnabled',
  ollamaCloudApiKey: 'ollamaCloudEnabled',
};
const settings = (over: object = {}) => ({ slackEnabled: false, ...over }) as unknown as AppSettings;
const set = (current: AppSettings, field: string, value: string | null) => {
  const r = setSecret(current, field, value);
  if (!r.ok) throw new Error(r.error);
  return r.settings as unknown as Record<string, unknown>;
};

beforeEach(() => {
  for (const dir of [DATA_DIR, PRIVATE_DIR]) {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
  }
});

describe('a key set or cleared moves its own switch', () => {
  it.each(Object.entries(SERVICES))('N1, N2. %s: on when set, off when cleared, and no other switch', (key, enabled) => {
    // The record every start of Tars makes: without it, a key of the four services read since 2.1.3 is noted until it is there.
    const on = set(settings({ keptOnOpenRouter: {} }), key, 'k-invented');
    expect(on).toEqual({ slackEnabled: false, keptOnOpenRouter: {}, [key]: 'k-invented', [enabled]: true });
    for (const cleared of [null, '']) expect(set(on as unknown as AppSettings, key, cleared)).toEqual({ slackEnabled: false, keptOnOpenRouter: {}, [key]: '', [enabled]: false });
  });

  it('N1. a new key pasted over an old one turns on a switch that was off', () => {
    expect(set(settings({ mimoApiKey: 'k-old', mimoEnabled: false }), 'mimoApiKey', 'k-new').mimoEnabled).toBe(true);
  });

  it('N2. the other secrets move no switch', () => {
    for (const field of ['slackBotToken', 'discordBotToken', 'socialDataApiKey', 'xApiKey', 'memoryHonchoApiKey', 'customOpenAIApiKey']) {
      expect(set(settings(), field, 'k-invented'), field).toEqual({ slackEnabled: false, [field]: 'k-invented' });
    }
  });

  it('N8. a blank key turns nothing on, and a field Settings does not set changes nothing', () => {
    expect(set(settings(), 'mimoApiKey', '   ').mimoEnabled).toBe(false);
    expect(setSecret(settings(), 'mimoEnabled', 'x').ok).toBe(false);
  });

  it('N9. a key with a line break inside is refused, without being quoted; the ones around it are only trimmed', () => {
    for (const broken of ['k-inv\nented', 'k-inv\r\nented', 'k-inv\u0000ented']) {
      const r = setSecret(settings(), 'mimoApiKey', broken);
      expect(r.ok).toBe(false);
      expect(JSON.stringify(r)).not.toContain('k-inv');
    }
    expect(set(settings(), 'mimoApiKey', '\n k-invented\r\n').mimoApiKey).toBe('k-invented');
  });
});

/** What Tars holds after it is quit and started again (main.ts, loadAppSettings). */
const restarted = (s: AppSettings) => {
  saveSettingsSplit(s);
  return switchOnUntouched(loadSettingsWithSecrets() as AppSettings) as unknown as Record<string, unknown>;
};

describe('at the next start', () => {
  it('N3. a switch the person turned off stays off, and so it does through another save', () => {
    const pasted = set(settings(), 'mimoApiKey', 'k-invented') as unknown as AppSettings;
    const off = keepSecrets(pasted, { mimoEnabled: false });
    expect(restarted(off)).toMatchObject({ mimoEnabled: false, mimoApiKey: 'k-invented' });
    expect(keepSecrets(off, { slackEnabled: true })).toMatchObject({ mimoEnabled: false });
  });

  it('N4. a key pasted before 2.1.3 whose switch was never touched is usable', () => {
    expect(restarted(settings({ mimoApiKey: 'k-invented', deepSeekApiKey: 'k-other', deepSeekEnabled: false })))
      .toMatchObject({ mimoEnabled: true, deepSeekEnabled: false });
  });

  it('N5. a service with no key is left as it is', () => {
    const after = restarted(settings({ veniceApiKey: '', qwenEnabled: true }));
    expect(after).not.toHaveProperty('veniceEnabled');
    expect(after).not.toHaveProperty('nvidiaEnabled');
    expect(after.qwenEnabled).toBe(true);
  });
});

describe("the page's own copy", () => {
  it('N6. draws the switch the engine set, and leaves the others', () => {
    const before = { mimoEnabled: false, qwenEnabled: true, secretsSet: { mimoApiKey: false } };
    expect(withSecretState(before, 'mimoApiKey', true)).toEqual({ mimoEnabled: true, qwenEnabled: true, secretsSet: { mimoApiKey: true } });
    expect(withSecretState({ ...before, mimoEnabled: true }, 'mimoApiKey', false).mimoEnabled).toBe(false);
    expect(withSecretState({ secretsSet: {} }, 'slackBotToken', true)).toEqual({ secretsSet: { slackBotToken: true } });
  });

  it('N7. knows the same switches as the engine, the eleven', () => {
    expect(KEY_SWITCHES).toEqual(SERVICES);
    expect(WINDOW_SWITCHES).toEqual(KEY_SWITCHES);
  });
});
