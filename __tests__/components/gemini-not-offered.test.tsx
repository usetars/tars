import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { mount, settle, elements, ofType, type Mount } from './hook-runtime';
import { ProviderAndModel } from '../../src/components/NewChatModal/ProviderAndModel';
import { AgentOptionsBody } from '../../src/components/NewChatModal/AgentOptionsBody';
import { MembersTable } from '../../src/components/NewChatModal/MembersTable';
import { TemplateFormDialog } from '../../src/components/Templates/TemplateFormDialog';
import { useShownClis } from '../../src/hooks/useShownClis';
import { Dropdown } from '../../src/components/ui';
import { PROVIDER_REGISTRY, offeredProviders, providerWord } from '../../src/lib/providers';
import { CLIS, shownClis } from '../../src/lib/clis';
import type { AgentTemplate, TeamTemplateMember } from '../../src/types/electron';

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  ...(await import('./hook-runtime')).hooks,
}));
vi.mock('../../src/hooks/useClaudeAccounts', () => ({ useClaudeAccounts: () => ({ view: null }) }));
vi.mock('../../src/hooks/useCliDetection', () => ({
  useCliDetection: () => ({ paths: { claude: '/bin/claude', gemini: '/bin/gemini' }, detecting: false, detectAgain: async () => ({ claude: '/bin/claude', gemini: '/bin/gemini' }) }),
}));

/**
 * The window offers Gemini CLI nowhere a new agent is made or a CLI is set up (2.1.0, the owner's order of 2026-12-16),
 * and an agent already on it is shown as it was.
 *
 * Every way it can fail, written before the code:
 * 1. New agent offers it: among the tiles, or in "another provider" now that it is no tile.
 * 2. Edit agent offers it to an agent of another provider, there too or in the CLI binary list.
 * 3. Edit agent of an agent on it does not show its tile, or loses the tile once another is clicked, so the agent
 *    cannot be put back on the CLI it has without closing the dialog; or hides its binary.
 * 4. New team offers it to a member, or a saved team that holds one shows that member with no provider.
 * 5. A template's form offers it, or the form of a template already on it shows no provider.
 * 6. Settings > Providers or Settings > CLI Paths lists it with no Gemini key saved and no Gemini agent; or does not
 *    with either one: a key nobody can see any more is a secret its owner cannot take back.
 * 6b. The key cleared, and no agent on it, its row stays, or the page is left on a CLI it no longer lists.
 * 7. CLI Paths, saved, drops the gemini path set before: the agents on it would lose their binary.
 * 8. Its name and logo leave the registry, so an agent on it reads as another, or as nothing.
 * 9. Google's models leave with it: Antigravity, its models, and OpenRouter's Gemini stay.
 *
 * Series 2 (#961, frame 2.18; QA's port of 18/12): Settings > AI providers is one list, its "Coding agents" drawn from
 * useShownClis (AIProvidersSection), and each CLI's page holds its Program location; CliPanels is now one CLI's page
 * and CLIPathsSection is drawn by no page. So 6 and 6b read the list where the page reads it, useShownClis, and 7
 * goes: no page saves the paths of every CLI at once any more (a CLI's Choose… writes its own key), which this file
 * cannot reach; that is the e2e's to cover.
 */

type El = { type: unknown; props: Record<string, unknown> };
type Option = { value: string; label: string; disabled?: boolean };
let page: Mount<unknown> | null = null;
/** What main answers of the keys saved and of the fleet. */
const saved: { keys: Array<{ id: string; hasKey: boolean }>; agents: Array<{ id: string; provider?: string }> } = { keys: [], agents: [] };
const KEY = [{ id: 'codex', hasKey: true }, { id: 'gemini', hasKey: true }];
const NO_KEY = [{ id: 'codex', hasKey: true }, { id: 'gemini', hasKey: false }];
const AGENT = [{ id: 'a' }, { id: 'g', provider: 'gemini' }];
const NO_AGENT = [{ id: 'a' }, { id: 'c', provider: 'codex' }];
beforeEach(() => {
  saved.keys = NO_KEY;
  saved.agents = NO_AGENT;
  vi.stubGlobal('window', { electronAPI: {
    cliKeys: { list: async () => saved.keys }, agent: { list: async () => saved.agents }, cliPaths: { detect: async () => ({ claude: '/bin/claude', gemini: '/bin/gemini', antigravity: '/bin/agy' }) },
  } });
});
afterEach(() => { page?.unmount(); page = null; vi.unstubAllGlobals(); });

const installed = Object.fromEntries(PROVIDER_REGISTRY.map(p => [p.id, true]));
const dropdown = (tree: unknown, ariaLabel: string) => (ofType(tree, Dropdown) as unknown as El[]).find(d => d.props.ariaLabel === ariaLabel);
const valuesOf = (d: El | undefined) => ((d?.props.options ?? []) as Option[]).map(o => o.value);
const tiles = () => (elements(page!.result) as unknown as El[]).map(el => el.props['data-provider-state']).filter(Boolean);

const picker = (provider: string, ownProvider?: string) => {
  page = mount(() => ProviderAndModel({
    provider: provider as never, ownProvider: ownProvider as never, onProviderChange: () => {}, model: 'default', onModelChange: () => {}, installedProviders: installed,
  }));
};

// Series 2 (#974, the owner's of 18 December; QA's port of 18/12): New and Edit agent pick the provider in one list,
// "What it runs", which replaced the tiles and "Another provider"; cases 1 to 3 read that list.
describe('New agent and Edit agent', () => {
  const runs = () => valuesOf(dropdown(page!.result, 'What it runs'));

  it('1, 2. offer it nowhere in the list, on any other provider', () => {
    for (const provider of ['claude', 'codex', 'antigravity']) {
      for (const own of [undefined, provider]) {
        picker(provider, own);
        expect(tiles(), 'no tile any more').toEqual([]);
        expect(runs(), provider).not.toContain('gemini');
        page!.unmount();
      }
    }
    picker('claude');
    for (const id of ['claude', 'codex', 'grok', 'antigravity']) expect(runs(), id).toContain(id);
  });

  it('3. an agent on it keeps it in its list, and still has it once another is picked', () => {
    picker('gemini', 'gemini');
    expect(runs()).toContain('gemini');
    page!.unmount();
    picker('claude', 'gemini');
    expect(runs()).toContain('gemini');
    page!.unmount();
    picker('claude', 'codex');
    expect(runs()).not.toContain('gemini');
  });

  it('2, 3. the CLI binary list holds its binary for an agent on it only', async () => {
    for (const [provider, shown] of [['claude', false], ['gemini', true]] as const) {
      page = mount(() => AgentOptionsBody({
        skills: [], skillDescriptions: new Map(), selectedSkills: [], onToggleSkill: () => {}, effort: 'medium', onEffortChange: () => {},
        permissionMode: 'auto', onPermissionModeChange: () => {}, useWorktree: false, onToggleWorktree: () => {}, branchName: '', onBranchNameChange: () => {},
        isOrchestrator: false, onOrchestratorToggle: () => {}, cliPath: '', onCliPathChange: () => {}, provider,
      }));
      await settle();
      const values = valuesOf(dropdown(page.result, 'CLI binary'));
      expect(values, provider).toContain('/bin/agy');
      expect(values.includes('/bin/gemini'), provider).toBe(shown);
      page.unmount();
    }
  });
});

describe('New team', () => {
  it('4. offers it to no member, and still names it for a member a saved team has on it', () => {
    const member = (name: string, provider: string) => ({ name, character: 'robot', provider, permissionMode: 'auto', skills: [] }) as unknown as TeamTemplateMember;
    page = mount(() => MembersTable({
      members: [member('Frontend', 'claude'), member('QA', 'gemini')], projectPath: '/work/my-app', selected: new Set([0, 1]),
      onToggleSelect: () => {}, onPatch: () => {}, onRemove: () => {}, onAdd: () => {}, availability: installed,
    }));
    const providers = (ofType(page.result, Dropdown) as unknown as El[]).filter(d => valuesOf(d).includes('claude'));
    expect(providers).toHaveLength(2);
    expect(valuesOf(providers[0])).not.toContain('gemini');
    expect(valuesOf(providers[0])).toContain('antigravity');
    // Its own row reads Gemini, and no member can be put on it.
    expect((providers[1].props.options as Option[]).find(o => o.value === 'gemini')).toMatchObject({ label: 'Gemini', disabled: true });
  });
});

describe('a template', () => {
  it('5. its form offers it only to a template already on it', () => {
    const form = (provider?: string) => {
      page = mount(() => TemplateFormDialog({
        initialTemplate: provider ? ({ displayName: 'T', provider, skills: [] } as unknown as AgentTemplate) : null,
        installedSkills: [], onClose: () => {}, onSubmit: async () => ({ success: true }),
      }));
      const values = valuesOf(dropdown(page.result, 'Provider'));
      page.unmount();
      return values;
    };
    // Every provider a new agent may have, not Claude and Codex alone (BAC-1174).
    const offered = offeredProviders().map(p => p.id);
    expect(offered).toEqual(expect.arrayContaining(['claude', 'codex', 'grok', 'pi', 'amp']));
    expect(form()).toEqual(offered);
    expect(form('claude')).toEqual(offered);
    expect(form('gemini')).toEqual([...offered, 'gemini']);
  });
});

describe('Settings', () => {
  /** The CLIs the AI providers list draws, as the page reads them (useShownClis), "to come" ones left out. */
  const listed = () => (page!.result as ReturnType<typeof useShownClis>).clis.filter(c => !c.soon).map(c => c.name);

  for (const [what, keys, agents, shown] of [
    ['a saved key alone', KEY, NO_AGENT, true], ['an agent alone', NO_KEY, AGENT, true], ['neither', NO_KEY, NO_AGENT, false],
  ] as const) {
    it(`6. AI providers, with ${what}: ${shown ? 'list it' : 'do not list it'}`, async () => {
      saved.keys = [...keys];
      saved.agents = [...agents];
      page = mount(() => useShownClis());
      await settle();
      expect(listed().includes('Gemini CLI'), 'AI providers').toBe(shown);
      expect(listed()).toContain('Antigravity');
    });
  }

  it('6b. its key cleared, with no agent on it, its row goes', async () => {
    saved.keys = KEY;
    page = mount(() => useShownClis());
    await settle();
    expect(listed()).toContain('Gemini CLI');
    // The key's row tells the list once its key is cleared (readKeys), and the list reads the keys again.
    saved.keys = NO_KEY;
    await (page.result as ReturnType<typeof useShownClis>).readKeys();
    await settle();
    expect(listed()).not.toContain('Gemini CLI');
  });
});

describe('what stays', () => {
  it('8. its name and its logo, for the agents on it', () => {
    expect(PROVIDER_REGISTRY.find(p => p.id === 'gemini')).toMatchObject({ label: 'Gemini', icon: { type: 'svg-gemini' } });
    expect(providerWord('gemini')).toBe('gemini');
    expect(CLIS.find(c => c.id === 'gemini')).toMatchObject({ name: 'Gemini CLI', command: 'gemini' });
  });

  it('9. every other provider and CLI, and Google\'s models on them', () => {
    // custom-openai is retired like Gemini since chapter c2 (#961, the orchestrator's decision of 18/12): Custom
    // (OpenAI-compatible) holds only your model servers, so no new agent is offered either; every other one is.
    expect(offeredProviders().map(p => p.id)).toEqual(PROVIDER_REGISTRY.map(p => p.id).filter(id => id !== 'gemini' && id !== 'custom-openai'));
    const without = CLIS.map(c => c.id).filter(id => id !== 'gemini');
    for (const unread of [null, []]) expect(shownClis(unread, unread).map(c => c.id)).toEqual(without);
    expect(offeredProviders().find(p => p.id === 'antigravity')!.models.some(m => m.id.startsWith('gemini-'))).toBe(true);
    expect(offeredProviders().find(p => p.id === 'openrouter')!.models.some(m => m.id.startsWith('google/gemini-'))).toBe(true);
  });
});
