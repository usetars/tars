import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mount, ofType, type Mount } from './hook-runtime';
import type { AgentStatus } from '../../src/types/electron';

/**
 * A second project chosen in an agent's window (BAC-1162): its folder is kept, then the running CLI is told by
 * `/add-dir`. How it fails, written before the code:
 * 1. the command and its Enter go in one string (sendInput), which Codex keeps in its field;
 * 2. the CLI is told first: an asleep agent, which that wakes, starts without the folder;
 * 3. a folder Tars refused is told to the CLI all the same;
 * 4. codex is typed a command it does not have, which stays in its field;
 * 5. a folder taken away types something;
 * 6. a command that was not typed (a question is open) undoes the choice, or throws.
 */

vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  ...(await import('./hook-runtime')).hooks,
}));
const none = () => null;
vi.mock('../../src/components/AgentWorld/useAgentDialogTerminal', () => ({
  useAgentDialogTerminal: () => ({ terminalReady: true, terminalRef: { current: null }, xtermRef: { current: null }, isAtBottom: true, scrollToBottom: () => {} }),
}));
vi.mock('../../src/components/AgentWorld/useQuickTerminal', () => ({
  useQuickTerminal: () => ({ quickTerminalReady: false, hasActiveTerminal: false, quickTerminalRef: { current: null }, quickXtermRef: { current: null }, closeQuickTerminal: () => {} }),
}));
vi.mock('../../src/hooks/useMessagesWaiting', () => ({ useMessageWaiting: () => undefined }));
vi.mock('../../src/components/AgentWorld/AgentDialogHeader', () => ({ AgentDialogHeader: none }));
vi.mock('../../src/components/AgentWorld/AgentDialogFooter', () => ({ AgentDialogFooter: none }));
vi.mock('../../src/components/AgentWorld/AgentDialogSidebar', () => ({ AgentDialogSidebar: () => null }));
vi.mock('../../src/components/AgentWorld/AgentDialogSuperAgentSidebar', () => ({ AgentDialogSuperAgentSidebar: none }));
vi.mock('../../src/components/MessageWaitingNotice', () => ({ default: none }));
vi.mock('../../src/components/PermissionAskNotice', () => ({ default: none }));
vi.mock('../../src/components/PermissionDecisionsList', () => ({ AgentPermissionDecisions: none }));
vi.mock('../../src/components/TaskBanner', () => ({ default: none }));

import AgentTerminalDialog from '../../src/components/AgentWorld/AgentTerminalDialog';
import { AgentDialogSidebar } from '../../src/components/AgentWorld/AgentDialogSidebar';

const g = globalThis as unknown as { window?: unknown };
const PIER = '/srv/pier';
let calls: Array<[string, unknown]>;
let sent: { success: boolean; error?: string };
let kept: { success: boolean; error?: string };
let dialog: Mount<unknown> | undefined;

function choose(path: string | null, over: Partial<AgentStatus> = {}): Promise<void> {
  const agent = { id: 'a1', name: 'Planner', status: 'idle', provider: 'claude', projectPath: '/srv/harbor', skills: [], output: [], lastActivity: '2026-12-23T08:00:00.000Z', ...over } as AgentStatus;
  dialog = mount(() => AgentTerminalDialog({
    agent, open: true, onClose: () => {}, onStart: () => {}, onStop: () => {}, onAgentUpdated: () => { calls.push(['updated', null]); },
  } as Parameters<typeof AgentTerminalDialog>[0]));
  const sidebar = ofType(dialog.result, AgentDialogSidebar)[0];
  return (sidebar.props.onSetSecondaryProject as (p: string | null) => Promise<void>)(path);
}

beforeEach(() => {
  calls = [];
  sent = { success: true };
  kept = { success: true };
  g.window = { electronAPI: { agent: {
    sendInput: async (p: unknown) => { calls.push(['sendInput', p]); return { success: true }; },
    sendLine: async (p: unknown) => { calls.push(['sendLine', p]); return sent; },
    setSecondaryProject: async (p: unknown) => { calls.push(['kept', p]); return kept.success ? { ...kept, agent: {} } : kept; },
  } } };
});

afterEach(() => {
  dialog?.unmount();
  dialog = undefined;
  delete g.window;
});

const KEPT = ['kept', { id: 'a1', secondaryProjectPath: PIER }];
const TOLD = ['sendLine', { id: 'a1', text: `/add-dir ${PIER}` }];

describe("a second project chosen in the agent's window", () => {
  it('1, 2. is kept, then told to Claude Code as a text whose Enter Tars sends', async () => {
    await choose(PIER);
    expect(calls).toEqual([KEPT, ['updated', null], TOLD]);
  });

  it('3. is told to nobody when Tars refused the folder', async () => {
    kept = { success: false, error: 'Path does not exist' };
    await choose(PIER);
    expect(calls).toEqual([KEPT]);
  });

  it('4. is kept for codex, and nothing is typed into it', async () => {
    await choose(PIER, { provider: 'codex' });
    expect(calls).toEqual([KEPT, ['updated', null]]);
  });

  it('5. taken away, types nothing', async () => {
    await choose(null);
    expect(calls).toEqual([['kept', { id: 'a1', secondaryProjectPath: null }], ['updated', null]]);
  });

  it('6. stays chosen when the command could not be typed', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    sent = { success: false, error: 'The agent asks a question: answer it first' };
    await choose(PIER);
    expect(calls).toEqual([KEPT, ['updated', null], TOLD]);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});
