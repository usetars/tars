import { afterEach, describe, expect, it, vi } from 'vitest';
import { elements, mount, ofType, textOf, type Mount } from './hook-runtime';
import { ProviderAndModel } from '../../src/components/NewChatModal/ProviderAndModel';
import { Dropdown } from '../../src/components/ui';
import { keysFacts, programState, stateWord } from '../../src/lib/setup-programs';

/**
 * "What it runs", the list of programs of New and Edit agent, says a program's state in the setup assistant's words (3.0.0,
 * frames 1.29 to 1.31 of design/b/first-launch.pen). Written before the code. How it fails:
 * 1. A signed-out program is "signed out" here and "not signed in" in the assistant, in the list or in the line under it.
 * 2. A provider with no key is "no api key" here and "no key" there.
 * 3. A program that is ready, or not installed, is said in other words than there.
 */

let signedIn: boolean | null = null;
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  ...(await import('./hook-runtime')).hooks,
}));
vi.mock('../../src/hooks/useClaudeAccounts', () => ({ useClaudeAccounts: () => ({ view: { accounts: [{ id: 'default', signedIn }] } }) }));

type El = { type: unknown; props: Record<string, unknown> };
type Option = { value: string; hint?: string };
let page: Mount<unknown> | null = null;
afterEach(() => { page?.unmount(); page = null; signedIn = null; });

const open = (installedProviders: Record<string, boolean>) => {
  page = mount(() => ProviderAndModel({
    provider: 'claude', onProviderChange: () => {}, model: 'default', onModelChange: () => {}, installedProviders,
  }));
  const list = (ofType(page.result, Dropdown) as unknown as El[]).find(d => d.props.ariaLabel === 'What it runs');
  return (id: string) => (list?.props.options as Option[]).find(o => o.value === id)?.hint;
};
const assistant = (connected: boolean | null, found = true) => stateWord(programState({ found, version: null, connected }));

describe('What it runs', () => {
  it('says a signed-out program as the assistant does, in the list and under it (1)', () => {
    signedIn = false;
    expect(open({ claude: true })('claude')).toBe('not signed in');
    expect(assistant(false)).toBe('not signed in');
    const line = elements(page!.result).find(e => 'data-claude-signed-out' in e.props);
    expect(textOf(line)).toContain('Claude Code is not signed in');
  });
  it('says a provider with no key as the assistant does (2)', () => {
    expect(open({ claude: true })('deepseek')).toBe('no key');
    expect(stateWord(programState(keysFacts({ named: [], server: false, claude: true })))).toBe('no key');
  });
  it('says ready and not installed as the assistant does (3)', () => {
    const hint = open({ claude: true, deepseek: true });
    expect([hint('claude'), hint('deepseek'), hint('codex')]).toEqual([assistant(true), assistant(true), assistant(null, false)]);
    expect([hint('claude'), hint('codex')]).toEqual(['ready', 'not installed']);
  });
});
