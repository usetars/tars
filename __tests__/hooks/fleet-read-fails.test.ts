import { describe, it, expect, vi, afterEach } from 'vitest';
import { mount, settle } from '../components/hook-runtime';
import { useElectronAgents } from '../../src/hooks/useElectron';

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  ...(await import('../components/hook-runtime')).hooks,
}));

/**
 * The fleet could not be read, said by the hook every page reads it from (5.20 of design/b/shell-home.pen). Written
 * before the code. How it can fail:
 * 1. a list that throws reads as a fleet of nobody, so Home says "No agent yet." over agents that are there;
 * 2. read again and answered, the refusal stays on screen.
 */
describe('useElectronAgents, a list that throws', () => {
  const g = globalThis as unknown as { window?: unknown };
  afterEach(() => { delete g.window; vi.restoreAllMocks(); });

  it('says why, and no more once it is read (1, 2)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const noop = () => () => {};
    const list = vi.fn().mockRejectedValueOnce(new Error("Error invoking remote method 'agent:list': Error: agents.json is locked")).mockResolvedValue([]);
    g.window = { electronAPI: { agent: { list, onOutput: noop, onError: noop, onComplete: noop, onStatus: noop, onTick: noop } } };
    const hook = mount(() => useElectronAgents());
    expect(hook.result.readError).toBeNull();
    await settle();
    expect(hook.result).toMatchObject({ isLoading: false, readError: 'agents.json is locked' });
    await hook.result.refresh();
    await settle();
    expect(hook.result.readError).toBeNull();
    hook.unmount();
  });
});
