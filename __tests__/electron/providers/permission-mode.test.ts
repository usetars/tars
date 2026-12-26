import { describe, it, expect, vi } from 'vitest';

/**
 * Every program Tars runs is told the mode of its agent on its command line, normal included.
 *
 * What a line leaves out, the CLI decides, and its own default changes with its versions. How it fails, written before
 * the code:
 * 1. an agent set to normal, or to nothing, starts in the CLI's default mode instead of the one that asks;
 * 2. a mode the provider does not have (plan, on an agent kept from before it was refused) starts in that default too,
 *    where it is to run as normal;
 * 3. auto or bypass is no longer the one asked for, or two modes are on one line;
 * 4. a conversation continued or an orchestrator is not told;
 * 5. a provider added later leaves it out, and no test says so;
 * 6. a mode no record should hold reaches the command line, or the CLI's default.
 */
vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getAppPath: () => process.cwd(), isPackaged: false } }));

import { getAllProviders } from '../../../electron/providers';
import { posixWords } from '../../../electron/platform/posix-words';
import type { AgentPermissionMode } from '../../../electron/types';

/** The other programs told on their line, and what normal says there. */
const TOLD: Record<string, string> = {
  grok: '--permission-mode default',
  'qwen-code': '--approval-mode default',
  antigravity: '--settings {"agentMode":""}',
  gemini: '--approval-mode default',
};
/** Those whose normal is not a word of their line: each has its rule in its own test file. */
const ELSEWHERE = ['amp', 'codex', 'kilo', 'opencode', 'pi'];

const providers = getAllProviders();
const onClaude = providers.filter((p) => p.binaryName === 'claude');

/** The words of the line before the prompt's `--`. */
const own = (line: string): string[] => {
  const words = posixWords(line);
  return words.slice(0, words.includes('--') ? words.indexOf('--') : undefined);
};
const modesOf = (line: string): string[] => own(line).flatMap((word, i, words) =>
  word === '--permission-mode' ? [words[i + 1]] : word === '--dangerously-skip-permissions' ? ['bypassPermissions'] : []);

describe('every program is told the mode of its agent', () => {
  it('each provider of the registry runs Claude Code, or is named here (5)', () => {
    expect(onClaude).toHaveLength(14);
    expect(providers.filter((p) => p.binaryName !== 'claude').map((p) => p.id).sort()).toEqual([...Object.keys(TOLD), ...ELSEWHERE].sort());
  });

  for (const provider of onClaude) {
    const launched = (permissionMode: AgentPermissionMode | undefined, more = {}) =>
      modesOf(provider.buildInteractiveCommand({ binaryPath: 'claude', prompt: 'go on', permissionMode, ...more }));

    it(`${provider.id}: each of its modes, once, on a conversation continued and for an orchestrator too (1 to 4)`, () => {
      const plan = provider.id === 'claude' ? 'plan' : 'default';
      for (const more of [{}, { resumeSessionId: '0a1b2c3d-4e5f-4a6b-8c7d-8e9f0a1b2c3d' }, { orchestratorMode: true }]) {
        expect({ normal: launched('normal', more), plan: launched('plan', more), auto: launched('auto', more), bypass: launched('bypass', more), none: launched(undefined, more) })
          .toEqual({ normal: ['default'], plan: [plan], auto: ['auto'], bypass: ['bypassPermissions'], none: ['default'] });
      }
    });

    it(`${provider.id}: a mode it does not know asks (6)`, () => {
      expect(launched('everything' as AgentPermissionMode)).toEqual(['default']);
    });
  }

  for (const [id, said] of Object.entries(TOLD)) {
    it(`${id}: normal is said on its line (1)`, () => {
      const provider = providers.find((p) => p.id === id)!;
      for (const permissionMode of ['normal', undefined] as const) {
        expect(own(provider.buildInteractiveCommand({ binaryPath: '/opt/cli', prompt: 'go on', permissionMode })).join(' ')).toContain(said);
      }
    });
  }

  it('gemini: auto and bypass say nothing, as before, so it asks unless the user set it otherwise (3)', () => {
    const gemini = providers.find((p) => p.id === 'gemini')!;
    for (const permissionMode of ['auto', 'bypass'] as const) {
      expect(gemini.buildInteractiveCommand({ binaryPath: 'gemini', prompt: 'go on', permissionMode }), permissionMode).not.toMatch(/--approval-mode|--yolo/);
    }
  });
});
