import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { elements, mount, ofType, settle, textOf, type Mount } from './hook-runtime';
import NewChatModal from '../../src/components/NewChatModal';
import { AgentPanel } from '../../src/components/NewChatModal/AgentPanel';
import { Button, DialogShell } from '../../src/components/ui';
import { ENDPOINT_HARNESSES } from '../../electron/services/inference-endpoints';
import type { EditAgentData } from '../../src/components/NewChatModal/types';

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  ...(await import('./hook-runtime')).hooks,
}));
vi.mock('../../src/hooks/useElectron', () => ({ useElectronAgents: () => ({ agents: [] }) }));
vi.mock('../../src/components/NewChatModal/hooks/useSkillInstall', () => ({ useSkillInstall: () => ({ showInstallTerminal: false }) }));
vi.mock('../../src/hooks/useElectronTeamTemplates', () => ({ useElectronTeamTemplates: () => ({ teams: [] }) }));

/**
 * An agent on a model server, its form saved (2.1.3): what the save says of the server.
 *
 * How it fails, written before the code (2026-12-26), for each program main runs on a server, Claude Code among them:
 * 1. The name alone changed, the save names a server, or none: the agent leaves its own with nobody having asked.
 * 2. A server picked, left or changed in the form is not in the save.
 * 3. A program that runs on no server is saved with the last one's.
 */

type El = { type: unknown; props: Record<string, unknown> };
let page: Mount<unknown> | null = null;
beforeEach(() => vi.stubGlobal('window', { electronAPI: {} }));
afterEach(() => { page?.unmount(); page = null; vi.unstubAllGlobals(); });

const ON_A_SERVER = { projectPath: '/tmp/project-a', skills: [], permissionMode: 'normal', model: 'own-model', endpointId: 'ep-1', traces: true } as const;

/** The form open on an agent: `change` what the panel's fields do, then the save's updates. */
async function saved(agent: Partial<EditAgentData>, change: (panel: Record<string, (value: unknown) => void>) => void) {
  const editAgent = { id: 'a', name: 'Before', ...ON_A_SERVER, ...agent, skills: [] } as EditAgentData;
  const onUpdate = vi.fn(async (_id: string, _updates: Record<string, unknown>) => undefined);
  page = mount(() => NewChatModal({ open: true, onClose: () => {}, onSubmit: () => {}, onUpdate, editAgent, projects: [] }));
  await settle();
  change((ofType(page.result, AgentPanel) as unknown as El[])[0].props as never);
  await settle();
  const shell = (ofType(page.result, DialogShell) as unknown as El[])[0];
  const save = (elements(shell.props.footerRight) as unknown as El[]).find(el => el.type === Button && textOf(el.props.children as never) === 'Save changes')!;
  (save.props.onClick as () => void)();
  await settle();
  expect(onUpdate).toHaveBeenCalledTimes(1);
  return onUpdate.mock.calls[0][1];
}

describe('an agent on a model server, saved from its form', () => {
  it.each(ENDPOINT_HARNESSES)('1. %s, renamed: the save says nothing of its server', async (provider) => {
    const updates = await saved({ provider }, (panel) => panel.onNameChange('After'));
    expect(updates).toMatchObject({ name: 'After', provider, model: 'own-model' });
    expect(updates).not.toHaveProperty('endpointId');
    expect(updates).not.toHaveProperty('traces');
  });

  it('1. nor of one, for an agent that has none', async () => {
    const updates = await saved({ provider: 'claude', endpointId: undefined, traces: undefined }, (panel) => panel.onNameChange('After'));
    expect(updates).not.toHaveProperty('endpointId');
  });

  it('2. another server, or the program\'s own account, is in the save', async () => {
    expect(await saved({ provider: 'codex' }, (panel) => panel.onEndpointChoiceChange({ endpointId: 'ep-2', traces: true })))
      .toMatchObject({ endpointId: 'ep-2', traces: true });
    page?.unmount();
    // What picking one of Claude's own models does (ProviderAndModel, pickModel).
    expect(await saved({ provider: 'claude' }, (panel) => { panel.onEndpointChoiceChange({ endpointId: null, traces: false }); panel.onModelChange('opus'); }))
      .toMatchObject({ endpointId: null, traces: false, model: 'opus' });
  });

  it('3. moved to a program that runs on no server, it leaves it', async () => {
    expect(await saved({ provider: 'codex' }, (panel) => panel.onProviderChange('grok'))).toMatchObject({ provider: 'grok', endpointId: null, traces: false });
  });
});
