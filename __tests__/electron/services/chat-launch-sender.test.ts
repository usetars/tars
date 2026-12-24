import { describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * A chat's runner launched by a message keeps that message's sender for the launch (the QA's F7 on #569; the Audit's
 * L2): the delivery check retypes the task under it, never as Tars, if the launch's turn does not start.
 *
 * How it can fail:
 * F7. sendToChat launches the runner without the sender: its task would be retyped under Tars's line.
 * M1. (the Audit's M1 on #713, 2026-12-10, before the fix) The message the runner is launched on is never in its
 *     inbox: it is the launch's prompt, never typed through writeProgrammaticInput, where the inbox records. It must be
 *     recorded under its sender's line, typed into the terminal the runner starts in, as the session's prompt.
 * N1. (BAC-919, the third reading) A runner left asleep at launch is told why at its next one. That launch is refused, a
 *     start of the runner being in hand already: the note is lost with it, and the launch that goes through says nothing.
 */

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>());

vi.mock('node-pty', () => ({ spawn: vi.fn() }));
vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getAppPath: () => process.cwd(), isPackaged: false, getVersion: () => '2.0.0' },
  BrowserWindow: Object.assign(vi.fn(), { getAllWindows: () => [] }),
  Notification: vi.fn(),
  ipcMain: { handle: (channel: string, fn: (...args: unknown[]) => unknown) => { handlers.set(channel, fn); } },
}));

import { agents } from '../../../electron/core/agent-manager';
import { registerAgentLauncher, type AgentLaunchOptions } from '../../../electron/core/agent-launch';
import { registerChatHandlers } from '../../../electron/handlers/chat-handlers';
import { leaveRunnersAsleep, sendToChat } from '../../../electron/services/chat-runners';
import { chatLimitOf } from '../../../electron/services/chats';
import { createAgentInbox, resetAgentInbox } from '../../../electron/services/agent-inbox';
import { senderLine } from '../../../electron/core/pty-manager';
import type { AgentStatus } from '../../../electron/types';

/** A project with a chat whose runner is stopped. */
async function chatWithRunner() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-launch-sender-'));
  const project = path.join(dir, 'project');
  fs.mkdirSync(project);
  agents.clear();
  const put = (id: string, fields: Partial<AgentStatus>) => agents.set(id, {
    id, name: id, status: 'idle', provider: 'claude', projectPath: project, skills: [], output: [],
    lastActivity: '2026-10-29T08:00:00.000Z', ...fields,
  } as AgentStatus);
  put('lead', { role: 'orchestrator' });
  const store = registerChatHandlers({ agents, file: path.join(dir, 'chats.json') });
  const chat = (await handlers.get('chat:create')!({}, { projectPath: project, title: 'Release' })) as { id: string };
  put('runner', { role: 'worker', kind: 'chat', chatId: chat.id, teamOrchestratorId: 'lead', status: 'stopped' });
  expect(store.setRunner(chat.id, 'runner')).toMatchObject({ runnerId: 'runner' });
  return { dir, chat, put };
}

describe("a chat's runner launched by a message", () => {
  it("F7. is launched with that message's sender; M1. which is in its inbox, typed into its new terminal", async () => {
    const { dir, chat } = await chatWithRunner();
    const launched: Array<{ id: string; options?: AgentLaunchOptions }> = [];
    // The launch opens the runner's terminal, as startAgentCli does.
    registerAgentLauncher(async (id, _prompt, options) => {
      launched.push({ id, options });
      agents.get(id)!.ptyId = 'pty-runner';
      return { success: true };
    });
    const inbox = createAgentInbox({ file: path.join(dir, 'agent-inbox.json'), writeDelayMs: 0 });
    resetAgentInbox(inbox);

    try {
      await sendToChat(chat.id, 'LAUNCH-SENDER rebase onto main', { sender: { kind: 'channel', channel: 'Slack' } });
    } finally {
      resetAgentInbox(undefined);
    }

    expect(launched.map((l) => l.id)).toEqual(['runner']);
    expect(launched[0].options?.sender).toEqual({ kind: 'channel', channel: 'Slack' });
    const slack = { kind: 'channel' as const, channel: 'Slack' };
    expect(inbox.list('runner')).toEqual([expect.objectContaining({
      sender: slack, header: senderLine(slack), text: 'LAUNCH-SENDER rebase onto main', state: 'typed', typedIntoTerminal: 'pty-runner', launch: true,
    })]);
  });

  it('N1. keeps what it is told at its next launch when that launch is refused, and is told once', async () => {
    const { chat, put } = await chatWithRunner();
    // As many runners more recently active as this machine runs at once: this one is left asleep.
    const others = Array.from({ length: chatLimitOf(os.totalmem(), process.env).limit }, (_, i) => `other-${i}`);
    for (const id of others) put(id, { kind: 'chat', lastActivity: '2026-10-29T09:00:00.000Z' });
    expect([...leaveRunnersAsleep(['runner', ...others].map((agentId) => ({ agentId })))]).toEqual(['runner']);
    for (const id of others) agents.delete(id);
    const prompts: string[] = [];
    registerAgentLauncher(async (_id, prompt) => {
      prompts.push(prompt);
      return prompts.length === 1 ? { success: false, cliRunning: true, error: 'runner is already being started.' } : { success: true };
    });

    expect(await sendToChat(chat.id, 'FIRST')).not.toHaveProperty('success', true);
    expect(await sendToChat(chat.id, 'SECOND')).toMatchObject({ success: true });
    expect(await sendToChat(chat.id, 'THIRD')).toMatchObject({ success: true });

    const note = prompts[0].slice(0, -'FIRST'.length);
    expect(note.trim()).not.toBe('');
    expect(prompts).toEqual([`${note}FIRST`, `${note}SECOND`, 'THIRD']);
  });
});
