import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as os from 'node:os';

/**
 * A message sent to an agent whose CLI is starting goes in once that CLI takes keys (core/cli-ready.ts, read by
 * sessionUp in core/agent-launch.ts). Until 3.0.0 every CLI without Claude Code's hooks was up the moment its process
 * ran: a message was typed into a screen not yet reading, lost, and its sender told it was sent (#862).
 *
 * How it fails, written before the code:
 * 1. A message goes in before the CLI is ready: at once for opencode, pi, grok, amp and agy; for Gemini and Qwen Code
 *    before their field is drawn, the hook that registers the session coming first.
 *    opencode has a measured sign of its own, its bar: session-up-on-screen.test.ts.
 * 2. The wait is counted from the process: a CLI that takes seconds to draw is typed into before it reads.
 * 3. What the shell, or Tars, printed in that terminal before the CLI ran counts as its drawing, and so does a chunk of
 *    escapes with nothing to see (a Windows terminal opens with one).
 * 4. A CLI that never draws reads as up after a while: the message is typed into nothing and its sender told it went in.
 * 5. A second CLI in the same terminal inherits the drawing of the first.
 * 6. codex, which keeps what is typed from its first instant (measured on 0.163), is made to wait.
 * 7. A terminal nobody listens to, or with no mirror, holds every message for the whole launch.
 * 8. A field that reads otherwise than expected (a new version, another language) holds every message for the whole
 *    launch, and so does a Gemini whose hooks never registered.
 * 9. amp's task, typed in after its launch, goes in after a message sent meanwhile, or before amp reads.
 * 10. An agent stopped while it starts still reads as starting: whoever waits is held for a CLI that is gone.
 */

const terminals = vi.hoisted(() => new Map<string, unknown>());
const running = vi.hoisted(() => new Set<unknown>());
const written = vi.hoisted(() => [] as string[]);
/** Who prints in the terminal once it is taken: the shell reading its login files, or the CLI. */
const holder = vi.hoisted(() => ({ now: 'cli' as 'cli' | 'shell' }));

vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir() } }));
vi.mock('../../../electron/core/pty-manager', () => ({
  ptyProcesses: terminals,
  writeProgrammaticInput: (_pty: unknown, text: string) => { written.push(text); return 'written'; },
}));
vi.mock('../../../electron/core/agent-pty', () => ({ cliRunningIn: (p: unknown) => running.has(p) }));
vi.mock('../../../electron/core/end-of-turn', () => ({
  hasClaudeHooks: (a: { provider?: string }) => (a.provider ?? 'claude') === 'claude' || a.provider === 'qwen-code',
}));
vi.mock('../../../electron/services/agent-truth', () => ({ lastInterruptAt: () => undefined }));

import type { IPty } from 'node-pty';
import type { AgentProvider } from '../../../electron/types';
import { attachTerminalMirror } from '../../../electron/core/terminal-mirror';
import { TUI_SETTLE_MS, FIELD_WAIT_MS, heardInTerminal, listenForDrawing } from '../../../electron/core/cli-ready';
import { CLI_UP_MS, launchBegins, noteCliLaunched, resetLaunches, sessionStarted, sessionStarting } from '../../../electron/core/agent-launch';
import { typeLaunchTask } from '../../../electron/core/typed-task';

type Agent = { id: string; ptyId: string; provider: AgentProvider; sessionRegisteredAt?: string; lastTurnStartedAt?: string; stoppedAt?: string };
type Terminal = { ip: IPty; print(text: string): void };

/** A terminal as spawnAgentPty leaves it: its mirror, and its output listened to for the CLI's first drawing. */
function terminalOf(provider: AgentProvider, { listened = true, mirrored = true } = {}): Terminal {
  const listeners: Array<(data: string) => void> = [];
  const ip = {
    onData: (listener: (data: string) => void) => { listeners.push(listener); return { dispose() {} }; },
    onExit: () => ({ dispose() {} }),
  } as unknown as IPty;
  if (mirrored) attachTerminalMirror(ip as never, { cols: 120, rows: 40, watchRepaint: false, label: provider, cli: provider });
  if (listened) listenForDrawing(ip);
  terminals.set('pty', ip);
  return {
    ip,
    print: (text) => {
      for (const listener of listeners) listener(text);
      if (listened) heardInTerminal(ip, text, () => (running.has(ip) ? holder.now : null));
    },
  };
}

function launched(provider: AgentProvider, opts: { listened?: boolean; mirrored?: boolean; withTask?: boolean } = {}): { agent: Agent; terminal: Terminal } {
  const terminal = terminalOf(provider, opts);
  launchBegins('a', { withTask: opts.withTask });
  noteCliLaunched(terminal.ip);
  return { agent: { id: 'a', ptyId: 'pty', provider }, terminal };
}

const now = () => new Date().toISOString();
const FIELD = '> Type your message or @path/to/file';

beforeEach(() => {
  vi.useFakeTimers();
  terminals.clear();
  running.clear();
  written.length = 0;
  holder.now = 'cli';
  resetLaunches();
});
afterEach(() => { vi.useRealTimers(); });

describe('a CLI that gives no sign but its screen', () => {
  it.each(['pi', 'grok', 'amp', 'antigravity'] as const)('%s is up a settle after its first drawing, not when its process runs (1, 2)', async (provider) => {
    const { agent, terminal } = launched(provider);
    running.add(terminal.ip);
    expect(sessionStarting(agent), 'up the moment its process runs').toBe(true);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(sessionStarting(agent), 'counted from its process, nothing drawn yet').toBe(true);
    terminal.print('welcome\r\n> ');
    await vi.advanceTimersByTimeAsync(TUI_SETTLE_MS - 100);
    expect(sessionStarting(agent)).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    expect(sessionStarting(agent)).toBe(false);
  });

  it('is not taken to have drawn by what was printed before it ran, nor by escapes alone (3)', async () => {
    const { agent, terminal } = launched('pi');
    terminal.print("cd '/project' && opencode\r\n");
    running.add(terminal.ip);
    terminal.print('\x1b[?25l\x1b[2J\x1b[H\x1b]0;C:\\bin\\opencode.exe\x07');
    await vi.advanceTimersByTimeAsync(TUI_SETTLE_MS * 3);
    expect(sessionStarting(agent)).toBe(true);
  });

  it("is not taken to have drawn by what its login files print, while the shell still holds the terminal (3)", async () => {
    const { agent, terminal } = launched('pi');
    running.add(terminal.ip);
    holder.now = 'shell';
    terminal.print('Welcome back\r\n');
    await vi.advanceTimersByTimeAsync(TUI_SETTLE_MS * 2);
    expect(sessionStarting(agent), "up on the login files' words").toBe(true);
    holder.now = 'cli';
    terminal.print('opencode\r\n');
    await vi.advanceTimersByTimeAsync(TUI_SETTLE_MS - 100);
    expect(sessionStarting(agent)).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    expect(sessionStarting(agent)).toBe(false);
  });

  it('that is a script of that shell, and never shows another name, is up later rather than never (7)', async () => {
    const { agent, terminal } = launched('pi');
    running.add(terminal.ip);
    holder.now = 'shell';
    terminal.print('opencode\r\n');
    await vi.advanceTimersByTimeAsync(FIELD_WAIT_MS + 100);
    expect(sessionStarting(agent)).toBe(false);
  });

  it('never drawn, never up: a sender waits its time and is told, and the launch is given up at its bound (4)', async () => {
    const { agent, terminal } = launched('pi');
    running.add(terminal.ip);
    const told = sessionStarted(agent, 20_000);
    await vi.advanceTimersByTimeAsync(20_500);
    await expect(told).resolves.toBe(false);
    await vi.advanceTimersByTimeAsync(CLI_UP_MS);
    expect(sessionStarting(agent)).toBe(false);
  });

  it('launched again in the same terminal, draws again before it is up (5)', async () => {
    const { agent, terminal } = launched('pi');
    running.add(terminal.ip);
    terminal.print('first\r\n');
    await vi.advanceTimersByTimeAsync(TUI_SETTLE_MS + 100);
    expect(sessionStarting(agent)).toBe(false);

    launchBegins('a');
    noteCliLaunched(terminal.ip);
    await vi.advanceTimersByTimeAsync(TUI_SETTLE_MS + 100);
    expect(sessionStarting(agent), "up on the first CLI's drawing").toBe(true);
    terminal.print('second\r\n');
    await vi.advanceTimersByTimeAsync(TUI_SETTLE_MS + 100);
    expect(sessionStarting(agent)).toBe(false);
  });

  it('is up as before in a terminal nobody listens to (7)', () => {
    const { agent, terminal } = launched('pi', { listened: false });
    running.add(terminal.ip);
    expect(sessionStarting(agent)).toBe(false);
  });
});

describe('codex', () => {
  it('is up once it runs (6)', () => {
    const { agent, terminal } = launched('codex');
    expect(sessionStarting(agent)).toBe(true);
    running.add(terminal.ip);
    expect(sessionStarting(agent)).toBe(false);
  });
});

describe('a CLI whose field says it reads', () => {
  it.each(['gemini', 'qwen-code'] as const)('%s waits for its field, past the hook that registers its session (1)', async (provider) => {
    const { agent, terminal } = launched(provider);
    running.add(terminal.ip);
    terminal.print('starting\r\n');
    expect(sessionStarting(agent), 'up before its session').toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    agent.sessionRegisteredAt = now();
    expect(sessionStarting(agent), 'up while its SessionStart hooks still run').toBe(true);
    terminal.print(`${FIELD}\r\n`);
    await vi.advanceTimersByTimeAsync(50); // the mirror reads what is written on its own next tick
    expect(sessionStarting(agent)).toBe(false);
  });

  it.each(['gemini', 'qwen-code'] as const)('%s, started on a task, is up once that task runs, its field not looked for', (provider) => {
    const { agent, terminal } = launched(provider, { withTask: true });
    running.add(terminal.ip);
    agent.sessionRegisteredAt = now();
    terminal.print('working\r\n');
    expect(sessionStarting(agent)).toBe(true);
    agent.lastTurnStartedAt = now();
    expect(sessionStarting(agent)).toBe(false);
  });

  it.each(['gemini', 'qwen-code'] as const)('%s with a field that reads otherwise is up FIELD_WAIT_MS after its session (8)', async (provider) => {
    const { agent, terminal } = launched(provider);
    running.add(terminal.ip);
    terminal.print('Votre message\r\n');
    agent.sessionRegisteredAt = now();
    await vi.advanceTimersByTimeAsync(FIELD_WAIT_MS - 100);
    expect(sessionStarting(agent)).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    expect(sessionStarting(agent)).toBe(false);
  });

  it('gemini whose hooks never register is up FIELD_WAIT_MS after its first drawing; Qwen Code still waits for them (8)', async () => {
    const gemini = launched('gemini');
    running.add(gemini.terminal.ip);
    gemini.terminal.print('starting\r\n');
    await vi.advanceTimersByTimeAsync(FIELD_WAIT_MS + 100);
    expect(sessionStarting(gemini.agent)).toBe(false);

    const qwen = launched('qwen-code');
    running.add(qwen.terminal.ip);
    qwen.terminal.print('starting\r\n');
    await vi.advanceTimersByTimeAsync(FIELD_WAIT_MS + 100);
    expect(sessionStarting(qwen.agent)).toBe(true);
  });

  it('is up at its session in a terminal with no mirror to read (7)', () => {
    const { agent, terminal } = launched('qwen-code', { mirrored: false });
    running.add(terminal.ip);
    agent.sessionRegisteredAt = now();
    expect(sessionStarting(agent)).toBe(false);
  });
});

describe("amp's task, typed in after its launch", () => {
  const amp = { id: 'amp', taskTypedAfterLaunch: true, typedTask: ({ prompt }: { prompt: string }) => prompt } as never;

  it('goes in a settle after its first drawing, and a message waits for it (9)', async () => {
    const { agent, terminal } = launched('amp', { withTask: true });
    typeLaunchTask(amp, terminal.ip, { prompt: 'THE TASK' } as never);
    running.add(terminal.ip);
    await vi.advanceTimersByTimeAsync(8_000);
    expect(written, 'typed before amp drew anything').toEqual([]);
    terminal.print('amp\r\n');
    await vi.advanceTimersByTimeAsync(TUI_SETTLE_MS - 300);
    expect(written).toEqual([]);
    expect(sessionStarting(agent)).toBe(true);
    await vi.advanceTimersByTimeAsync(800);
    expect(written).toEqual(['THE TASK']);
    expect(sessionStarting(agent)).toBe(false);
  });

  it('never typed: whoever launched it is told, once, and nothing is typed (4, 9)', async () => {
    const { terminal } = launched('amp', { withTask: true });
    const lost = vi.fn();
    typeLaunchTask(amp, terminal.ip, { prompt: 'THE TASK' } as never, lost);
    running.add(terminal.ip);
    await vi.advanceTimersByTimeAsync(CLI_UP_MS + 5_000);
    expect(written).toEqual([]);
    expect(lost).toHaveBeenCalledTimes(1);
  });
});

describe('an agent stopped while it starts', () => {
  it('is no longer starting: whoever waits is let go at once (10)', async () => {
    const { agent, terminal } = launched('pi');
    running.add(terminal.ip);
    const waited = sessionStarted(agent, 20_000);
    await vi.advanceTimersByTimeAsync(1_000);
    agent.stoppedAt = now();
    terminals.delete('pty');
    await vi.advanceTimersByTimeAsync(200);
    await expect(waited).resolves.toBe(true);
  });

  it('started again after that stop, is starting (10)', async () => {
    const { agent, terminal } = launched('pi');
    agent.stoppedAt = now();
    await vi.advanceTimersByTimeAsync(1_000);
    launchBegins('a');
    running.add(terminal.ip);
    expect(sessionStarting(agent)).toBe(true);
  });
});
