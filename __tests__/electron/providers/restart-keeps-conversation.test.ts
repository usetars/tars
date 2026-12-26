import { describe, it, expect, vi } from 'vitest';

/**
 * Whether a restart goes on with an agent's conversation is said by its provider (`restartKeepsConversation`), and it
 * is what the provider's own command does. The window offers its Restart on that word alone
 * (services/tools-come-back.ts), so a wrong one loses a conversation.
 *
 * How it fails, written before the code:
 * 1. a provider says its restart goes on with the conversation, and its command names no session: the CLI begins a new one;
 * 2. a provider goes on with it and does not say so: its agents are never offered the restart;
 * 3. a provider added later says nothing: it must count as one that does not.
 *
 * The command is the one a restart builds (core/agent-restart.ts): the session it has just ended, forked.
 */

const { tmpDir } = vi.hoisted(() => ({
  tmpDir: process.getBuiltinModule('node:path').join(process.getBuiltinModule('node:os').tmpdir(), `tars-restart-keeps-${process.pid}-${Date.now()}`),
}));

vi.mock('os', async (importOriginal) => {
  const mod = await importOriginal<typeof import('os')>();
  return { ...mod, homedir: () => tmpDir };
});

import { getAllProviders } from '../../../electron/providers';

const UUID = '4ab31f00-ce51-4676-ab80-4023cf6e3f4e';
/** Kilo names its sessions its own way (providers/kilo-cli.ts). */
const sessionOf = (id: string) => (id === 'kilo' ? `ses_${'a1'.repeat(13)}` : UUID);

describe('a restart, provider by provider', () => {
  it.each(getAllProviders().map(p => [p.id, p] as const))('%s: its command goes on with the session, or it does not say so', (id, provider) => {
    const session = sessionOf(id);
    const command = provider.buildInteractiveCommand({
      agentId: 'agent-1', binaryPath: '/usr/local/bin/cli', prompt: '', resumeSessionId: session, forkSession: true,
      // agy asks its account about a model: its own choice here.
      ...(id === 'antigravity' ? {} : { model: 'some-model' }),
    });
    expect(command.includes(session)).toBe(provider.restartKeepsConversation === true);
  });
});
