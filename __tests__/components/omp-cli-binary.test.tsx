import { describe, it, expect, vi, afterEach } from 'vitest';
import { mount, settle, ofType, type Mount } from './hook-runtime';
import { AgentOptionsBody } from '../../src/components/NewChatModal/AgentOptionsBody';
import { Dropdown } from '../../src/components/ui';

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  ...(await import('./hook-runtime')).hooks,
}));

/**
 * The Program list of an agent's Options offers oh-my-pi's binary omp when Tars
 * detected it (2.1.1, BAC-906, PR #1003). The list is built from cliPaths:detect
 * through AgentOptionsBody's cliMap, which had every other CLI but omp.
 *
 * Every way it can fail, written before the code:
 * 1. cliPaths:detect reports omp and the list leaves it out, so an agent on omp
 *    cannot see which binary it runs, nor pick it.
 * 2. The option holds another path, label or hint than omp's own (the binary
 *    `omp`, named oh-my-pi as in src/lib/clis.ts and src/lib/providers.ts).
 * 3. The list offers omp when Tars detected no omp binary.
 * 4. The list offers omp to one provider only: every detected binary is offered
 *    to every agent, as Antigravity and the rest are (only the retired Gemini is
 *    kept off other providers).
 */

type El = { type: unknown; props: Record<string, unknown> };
type Option = { value: string; label: string; hint?: string };
let page: Mount<unknown> | null = null;

const optionsFor = async (provider: string, detected: Record<string, string>) => {
  vi.stubGlobal('window', { electronAPI: { cliPaths: { detect: async () => detected } } });
  page = mount(() => AgentOptionsBody({
    skills: [], skillDescriptions: new Map(), selectedSkills: [], onToggleSkill: () => {}, effort: 'medium', onEffortChange: () => {},
    permissionMode: 'auto', onPermissionModeChange: () => {}, isOrchestrator: false, onOrchestratorToggle: () => {},
    cliPath: '', onCliPathChange: () => {}, provider,
  }));
  await settle();
  const dropdown = (ofType(page.result, Dropdown) as unknown as El[]).find(d => d.props.ariaLabel === 'CLI binary');
  const options = (dropdown?.props.options ?? []) as Option[];
  page.unmount();
  page = null;
  return options;
};

afterEach(() => { page?.unmount(); page = null; vi.unstubAllGlobals(); });

describe('the Program list and omp', () => {
  it('1, 2. lists the detected omp binary, named oh-my-pi, on an agent of omp', async () => {
    const options = await optionsFor('omp', { claude: '/bin/claude', omp: '/bin/omp' });
    expect(options.find(o => o.value === '/bin/omp')).toEqual({ value: '/bin/omp', label: 'oh-my-pi', hint: '/bin/omp' });
  });

  it('4. lists it on an agent of another provider too', async () => {
    const options = await optionsFor('claude', { claude: '/bin/claude', omp: '/bin/omp' });
    expect(options.map(o => o.value)).toContain('/bin/omp');
  });

  it('3. lists no omp binary when Tars detected none', async () => {
    const options = await optionsFor('omp', { claude: '/bin/claude' });
    expect(options.map(o => o.value)).not.toContain('/bin/omp');
    expect(options.filter(o => o.label === 'oh-my-pi')).toEqual([]);
  });
});
