import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as os from 'node:os';

/**
 * Kilo's TUI takes about four seconds to draw over the shell (kilo 7.9.0, measured on 2026-12-20: bracket-paste at
 * 1.5 s, "Ask anything" and the footer at 4.0 s). Tars used to count a non-Claude CLI as up the moment its process
 * ran, so a delegated task was typed into the shell before Kilo took the terminal: kilo-real-1 lost it there and
 * the lead got no answer. The launch now waits for Kilo's own screen.
 *
 * How it fails, written before the code:
 * 1. A Kilo terminal that is still a shell, or a TUI that has not drawn its input box and footer, reads as up: a
 *    task goes into the shell instead of Kilo.
 * 2. A Kilo launch that carries a task (--prompt) is held for the TUI's input box even after its turn has begun.
 * 3. A terminal without a mirror (xterm-headless could not load) holds every message for the whole boot window.
 * 4. Another CLI's terminal is read for Kilo's markers and held by mistake.
 */

type FakePty = { onData: (listener: (data: string) => void) => { dispose(): void }; onExit: () => { dispose(): void }; emit(data: string): void };
const terminals = vi.hoisted(() => new Map<string, unknown>());
const running = vi.hoisted(() => new Set<unknown>());

function fakePty(): FakePty {
  const listeners: Array<(data: string) => void> = [];
  return {
    onData: (listener) => { listeners.push(listener); return { dispose() {} }; },
    onExit: () => ({ dispose() {} }),
    emit: (data) => { for (const listener of listeners) listener(data); },
  };
}

vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir() } }));
vi.mock('../../../electron/core/pty-manager', () => ({ ptyProcesses: terminals }));
vi.mock('../../../electron/core/agent-pty', () => ({ cliRunningIn: (p: unknown) => running.has(p) }));
vi.mock('../../../electron/core/end-of-turn', () => ({ hasClaudeHooks: () => false }));
vi.mock('../../../electron/services/agent-truth', () => ({ lastInterruptAt: () => undefined }));

import { attachTerminalMirror } from '../../../electron/core/terminal-mirror';
import { launchBegins, resetLaunches, sessionStarting, sessionStarted, agentTakesTyping } from '../../../electron/core/agent-launch';
import type { IPty } from 'node-pty';

const TUI = [
  ' Ask anything... "Fix a TODO in the codebase"',
  '',
  ' Code auto · DeepSeek-V4.1-Flash-1214 Tars endpoint',
  '',
  '                                                 tab agents  ctrl+p commands',
].join('\r\n');

function mirrored(cli: string, rows: string): { pty: FakePty; ip: IPty } {
  const pty = fakePty();
  attachTerminalMirror(pty as never, { cols: 120, rows: 40, watchRepaint: false, label: 'kilo', cli });
  pty.emit('\x1b[2J\x1b[H' + rows);
  return { pty, ip: pty as never };
}

beforeEach(() => {
  vi.useFakeTimers();
  terminals.clear();
  running.clear();
  resetLaunches();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("Kilo's launch waits for its TUI", () => {
  it('1. a Kilo terminal still on the shell or a half-drawn TUI is not up, so nothing is typed', async () => {
    const { pty, ip } = mirrored('kilo', '$ kilo --model tars-endpoint/DeepSeek-V4.1-Flash-1214 --auto');
    running.add(pty);
    terminals.set('pty-k', ip);
    const agent = { id: 'k', ptyId: 'pty-k', provider: 'kilo' as const };
    launchBegins('k', { withTask: false });

    expect(sessionStarting(agent), 'the launch reads as done before Kilo takes keys').toBe(true);
    expect(agentTakesTyping(agent, ip), 'Tars would type into the shell').toBe('launch');
    const early = sessionStarted(agent, 250);
    await vi.advanceTimersByTimeAsync(400);
    await expect(early).resolves.toBe(false);

    // The input box alone, before the footer paints: still not ready.
    pty.emit('\x1b[2J\x1b[H Ask anything...');
    expect(sessionStarting(agent)).toBe(true);

    pty.emit('\x1b[2J\x1b[H' + TUI);
    expect(sessionStarting(agent)).toBe(false);
    expect(agentTakesTyping(agent, ip)).toBeNull();
  });

  it('2. a launch carrying a task is up once that turn has begun, even before the input box is drawn', () => {
    const { pty, ip } = mirrored('kilo', ' Working...');
    running.add(pty);
    terminals.set('pty-k', ip);
    const agent = { id: 'k', ptyId: 'pty-k', provider: 'kilo' as const } as { id: string; ptyId: string; provider: 'kilo'; lastTurnStartedAt?: string };
    const launch = launchBegins('k', { withTask: true }) as { since: number; withTask: boolean };
    expect(sessionStarting(agent), 'held before the task started').toBe(true);

    agent.lastTurnStartedAt = new Date(launch.since + 1).toISOString();
    expect(sessionStarting(agent), 'held after the task started').toBe(false);
  });

  it('3. a terminal with no mirror keeps the old rule instead of holding for the whole boot window', () => {
    const pty = fakePty();
    running.add(pty);
    terminals.set('pty-k', pty as never);
    const agent = { id: 'k', ptyId: 'pty-k', provider: 'kilo' as const };
    launchBegins('k', { withTask: false });

    expect(sessionStarting(agent)).toBe(false);
  });

  it("4. another CLI's terminal is not read for Kilo's markers", () => {
    const { pty, ip } = mirrored('codex', 'codex> ready');
    running.add(pty);
    terminals.set('pty-c', ip);
    const agent = { id: 'c', ptyId: 'pty-c', provider: 'codex' as const };
    launchBegins('c', { withTask: false });

    expect(sessionStarting(agent), 'codex does not send claude hooks and must come up at once').toBe(false);
  });
});
