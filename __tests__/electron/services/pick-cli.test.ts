import { describe, it, expect } from 'vitest';
import { pickCli, type PickFrom } from '../../../electron/services/pick-cli';
import { offeredProviderIds } from '../../../electron/providers/not-offered';
import type { AgentStatus, AppSettings } from '../../../electron/types';

/**
 * The CLI of an agent made with none named (services/pick-cli.ts, 3.0.0). Every way it fails, written before the code:
 *
 * 1. The agent that asks has a CLI a new agent may have, and another is taken.
 * 2. Its CLI takes no new agent, or Tars itself asks, and Claude Code is taken without a word.
 * 3. The user's last choice is passed over; or it is one an agent made, a chat's, or one on a server of models.
 * 4. The user's last choice is not on this computer, or its key is gone, and it is taken all the same.
 * 5. Nothing can run here, and an agent is made that cannot start; or the refusal names no CLI.
 * 6. The answer does not say why.
 * 7. A detection that fails refuses all, or a name with no path counts as a program found.
 * 8. The agent that asks runs on another computer, and its CLI, not on this one, is taken; or it is on a server of
 *    models the new agent does not get, and nothing says so.
 * 9. A program installed since the last look is refused as absent.
 * 10. Of several found, the one taken is not the window's first.
 * 11. A CLI the user moved an agent to, in the window, is not their last choice: the agent was made earlier, or by an
 *     agent.
 */

const agent = (over: Partial<AgentStatus>): AgentStatus => ({
  id: 'x', status: 'idle', projectPath: '/p', skills: [], output: [], lastActivity: '', obsidianVaultPaths: [], createdAt: '2026-12-01T00:00:00.000Z', ...over,
});
const pick = (over: Partial<PickFrom> & { found?: Record<string, string> } = {}) => {
  const { found = {}, ...rest } = over;
  return pickCli({ fleet: [], settings: {} as AppSettings, keyMissing: () => null, detect: async () => found, ...rest });
};
const ALL = { claude: '/b/claude', codex: '/b/codex', opencode: '/b/opencode', pi: '/b/pi' };

describe('the CLI of an agent made with none named', () => {
  it.each(offeredProviderIds())('1. %s, when the agent that asks runs on it', async (id) => {
    expect(await pick({ asker: { provider: id as never }, fleet: [agent({ provider: 'pi' })], found: ALL }))
      .toEqual({ provider: id, why: expect.stringContaining('the CLI of the agent that asked') });
  });

  it.each([['its CLI takes no new agent', { asker: { provider: 'gemini' as const } }], ['Tasmania asks', { asker: { provider: 'local' as const } }], ['Tars asks', {}]])('2, 3. %s: the user\'s last choice', async (_what, over) => {
    const fleet = [
      agent({ provider: 'claude', createdAt: '2026-12-02T00:00:00.000Z' }), agent({ provider: 'opencode', createdAt: '2026-12-05T00:00:00.000Z' }),
      agent({ provider: 'pi', createdAt: '2026-12-09T00:00:00.000Z', cliByAgent: true }), agent({ provider: 'pi', createdAt: '2026-12-09T00:00:00.000Z', obsidianVaultPaths: undefined }), agent({ provider: 'pi', createdAt: '2026-12-09T00:00:00.000Z', kind: 'chat' }),
      agent({ provider: 'codex', createdAt: '2026-12-09T00:00:00.000Z', endpointId: 'e-1' }),
    ];
    expect(await pick({ ...over, fleet, found: ALL })).toEqual({ provider: 'opencode', why: expect.stringContaining('the last one the user chose') });
  });

  it('4. not one that cannot run here: the one chosen before it', async () => {
    const fleet = [
      agent({ provider: 'codex', createdAt: '2026-12-03T00:00:00.000Z' }), agent({ provider: 'opencode', createdAt: '2026-12-05T00:00:00.000Z' }),
      agent({ provider: 'deepseek', createdAt: '2026-12-08T00:00:00.000Z' }),
    ];
    const keyMissing = (id: string) => (id === 'deepseek' ? 'No API key' : null);
    expect(await pick({ fleet, found: { claude: '/b/claude', codex: '/b/codex' }, keyMissing })).toMatchObject({ provider: 'codex' });
  });

  it('2, 6. never chosen: one found here, whichever it is', async () => {
    expect(await pick({ found: { pi: '/b/pi' } })).toEqual({ provider: 'pi', why: expect.stringContaining('found on this computer') });
  });

  it('5, 7. nothing here: refused, naming them all, a detection that fails included', async () => {
    for (const over of [{}, { detect: async () => { throw new Error('no shell'); } }, { found: { claude: '', codex: '' } }]) {
      const refused = await pick(over);
      expect(refused).toEqual({ refusal: expect.any(String) });
      for (const id of offeredProviderIds()) expect((refused as { refusal: string }).refusal).toContain(id);
    }
  });

  it('8. an agent on another computer: its CLI when it is on this one too, else another', async () => {
    const asker = { provider: 'codex' as const, remote: { hostId: 'h1', folder: '/w' } as never };
    expect(await pick({ asker, found: ALL })).toMatchObject({ provider: 'codex' });
    expect(await pick({ asker, found: { pi: '/b/pi' } })).toEqual({ provider: 'pi', why: expect.stringContaining('another computer') });
    expect(await pick({ asker: { provider: 'codex', endpointId: 'e-1' }, found: ALL })).toEqual({ provider: 'codex', why: expect.stringContaining('without its server of models') });
  });

  it('9. looks again before it refuses, for a program installed since', async () => {
    expect(await pick({ detect: async (_saved, refresh) => (refresh ? { pi: '/b/pi' } : {}) })).toMatchObject({ provider: 'pi' });
  });

  it('11. an agent the user moved to another CLI is a choice, at the hour of the move, whoever made it', async () => {
    const later = agent({ provider: 'claude', createdAt: '2026-12-05T00:00:00.000Z' });
    const moved = { provider: 'pi' as const, createdAt: '2026-12-01T00:00:00.000Z', cliChosenAt: '2026-12-08T00:00:00.000Z' };
    for (const over of [{}, { obsidianVaultPaths: undefined }]) expect(await pick({ fleet: [later, agent({ ...moved, ...over })], found: ALL })).toMatchObject({ provider: 'pi' });
  });

  it('10. of several, the window\'s first', async () => {
    expect(await pick({ found: { amp: '/b/amp', opencode: '/b/opencode', codex: '/b/codex' } })).toMatchObject({ provider: 'codex' });
  });

  it('7. a path set in Settings counts though the detection fails', async () => {
    const settings = { cliPaths: { codex: '/opt/codex' } } as AppSettings;
    expect(await pick({ settings, detect: async () => { throw new Error('no shell'); } })).toMatchObject({ provider: 'codex' });
  });
});
