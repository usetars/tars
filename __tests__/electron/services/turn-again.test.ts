/**
 * The one line Tars types into the terminal of an agent whose turn an outage cut (electron/services/turn-again.ts,
 * BAC-1254), on the real writer (core/pty-manager.ts).
 *
 * How it fails, written before the code:
 * T1 it is typed over a text somebody began, or waits behind it: sent, that text opens a turn, and the line comes on top;
 * T2 it is typed under the fingers of somebody at the terminal;
 * T3 it is typed into a menu or a question on the screen, whose answer its Enter would be;
 * T4 it is typed into a shell, its CLI gone, or for an agent that was removed;
 * T5 a note that waits for the agent's rest keeps it out for good: that rest comes only once the agent goes on;
 * T6 it goes in as somebody else's words, or as work handed over, which would open a second task.
 */
import '../../setup/throwaway-home';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { IPty } from 'node-pty';
import type { AgentStatus } from '../../../electron/types';

vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }));
const h = vi.hoisted(() => ({ dialog: false, cli: true, handed: [] as unknown[] }));
vi.mock('../../../electron/core/agent-launch', async (original) => ({ ...(await original<object>()), dialogShown: () => h.dialog }));
vi.mock('../../../electron/core/agent-pty', async (original) => ({ ...(await original<object>()), cliRunningIn: () => h.cli }));
vi.mock('../../../electron/services/task-ledger', async (original) => ({ ...(await original<object>()), noteHandOff: (...a: unknown[]) => { h.handed.push(a); } }));

import { typeAgain } from '../../../electron/services/turn-again';
import { agents } from '../../../electron/core/agent-manager';
import { PROGRAMMATIC_SUBMIT_DELAY_MS, TYPING_PAUSE_MS, ptyProcesses, resetTerminalInput, setTurnInProgressProbe, setTurnProbe, writeHumanInput, writeProgrammaticInput } from '../../../electron/core/pty-manager';

const LINE = 'Your model could not be reached.';
let written: string[];
let terminal: IPty;
let agent: AgentStatus;
const typed = () => written.join('');

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(h, { dialog: false, cli: true, handed: [] });
  written = [];
  terminal = { write: (data: string) => { written.push(data); } } as unknown as IPty;
  agent = { id: 'worker', status: 'running', provider: 'codex', ptyId: 'pty-1', projectPath: '/p', skills: [], output: [], lastActivity: '' } as unknown as AgentStatus;
  agents.set(agent.id, agent);
  ptyProcesses.set('pty-1', terminal);
  // Both, as the app does (wireDialogProbe, core/agent-manager.ts): the agent an outage cut is still at work.
  setTurnProbe(() => true);
  setTurnInProgressProbe((id) => agents.get(id)?.status === 'running');
});
afterEach(() => {
  resetTerminalInput(terminal);
  setTurnProbe(null);
  setTurnInProgressProbe(null);
  agents.clear();
  ptyProcesses.clear();
  vi.useRealTimers();
});

describe('the line that sends a cut turn on', () => {
  it("T6: goes in at once as Tars's own, submitted, and hands no work over", () => {
    expect(typeAgain(agent, LINE)).toBe('typed');
    vi.advanceTimersByTime(PROGRAMMATIC_SUBMIT_DELAY_MS + 100);
    expect(typed()).toContain('[Tars]');
    expect(typed()).toContain(LINE);
    expect(written.at(-1)).toBe('\r');
    expect(h.handed).toEqual([]);
  });

  it('T1: never over a text somebody began, nor behind it', () => {
    for (const ch of 'half a sentence') writeHumanInput(terminal, ch);
    vi.advanceTimersByTime(TYPING_PAUSE_MS + 1000);
    expect(typeAgain(agent, LINE)).toBe('later');
    writeHumanInput(terminal, '\r');
    vi.advanceTimersByTime(TYPING_PAUSE_MS + 5000);
    expect(typed()).not.toContain(LINE);
  });

  it('T2: nor while somebody types', () => {
    writeHumanInput(terminal, 'a');
    writeHumanInput(terminal, '\x7f');
    expect(typeAgain(agent, LINE)).toBe('later');
    vi.advanceTimersByTime(TYPING_PAUSE_MS + 1000);
    expect(typeAgain(agent, LINE)).toBe('typed');
  });

  it('T3: nor into a menu or a question', () => {
    h.dialog = true;
    expect(typeAgain(agent, LINE)).toBe('later');
    vi.advanceTimersByTime(60_000);
    expect(typed()).toBe('');
  });

  it('T4: nor with no CLI, no terminal, or no agent', () => {
    h.cli = false;
    expect(typeAgain(agent, LINE)).toBe('gone');
    h.cli = true;
    agents.clear();
    expect(typeAgain(agent, LINE)).toBe('gone');
    agents.set(agent.id, agent);
    ptyProcesses.clear();
    expect(typeAgain(agent, LINE)).toBe('gone');
    expect(typed()).toBe('');
  });

  it("T5: past a note that waits for the agent's rest, which still waits", () => {
    expect(writeProgrammaticInput(terminal, 'for later', true, { agentId: agent.id, from: 'Lead', sender: { kind: 'tars' }, untilRest: true })).toBe('held');
    expect(typeAgain(agent, LINE)).toBe('typed');
    vi.advanceTimersByTime(PROGRAMMATIC_SUBMIT_DELAY_MS + 100);
    expect(typed()).toContain(LINE);
    expect(typed()).not.toContain('for later');
  });
});
