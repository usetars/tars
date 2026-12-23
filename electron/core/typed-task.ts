import type * as pty from 'node-pty';
import { cliRunningIn } from './agent-pty';
import { writeProgrammaticInput, type WriteOutcome } from './pty-manager';
import { oweLaunchTask, screenSettled, TUI_SETTLE_MS } from './cli-ready';
import { CLI_UP_MS } from './agent-launch';
import type { CLIProvider, InteractiveCommandParams } from '../providers/cli-provider';

/**
 * A task typed into a CLI that takes none on its command line (amp: its only
 * way is `-x`, which runs once and exits, and its TUI takes a first message
 * from its input alone). The agent's permanent session is started bare, and
 * the task goes in like any message, once the CLI runs in its terminal (typed
 * earlier, it would reach the shell, which runs it as a command) and its
 * screen has settled from its first drawing (keys sent to a TUI still starting
 * are lost; cli-ready.ts).
 */

/** How long a CLI is given to start at all, as a launch is (agent-launch.ts, CLI_BOOT_MS). */
export const CLI_START_MS = 15_000;

export async function typeTaskWhenUp(
  ptyProcess: pty.IPty,
  task: string,
  opts: { settleMs?: number; maxMs?: number; stepMs?: number } = {},
): Promise<WriteOutcome | 'never-up'> {
  const step = opts.stepMs ?? 200;
  const began = Date.now();
  const settle = opts.settleMs ?? TUI_SETTLE_MS;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  while (!cliRunningIn(ptyProcess)) {
    if (Date.now() - began >= (opts.maxMs ?? CLI_START_MS)) return 'never-up';
    await sleep(step);
  }
  // Up, then given its settle time from its first drawing, and still up at its end. From its process in a terminal
  // nobody listens to. One that never draws is given up as its launch is.
  const ran = Date.now();
  while (!(screenSettled(ptyProcess, settle) ?? Date.now() - ran >= settle)) {
    if (Date.now() - began >= CLI_UP_MS) return 'never-up';
    await sleep(step);
    if (!cliRunningIn(ptyProcess)) return 'never-up';
  }
  return writeProgrammaticInput(ptyProcess, task, true);
}

/**
 * Every launch with a task calls this once its CLI's terminal is known: for a
 * CLI whose command carries no task (taskTypedAfterLaunch), the task is typed
 * in once it runs; for every other CLI, nothing. Until it is in, a message to
 * that agent waits. `lost` is told, once, when it could not be typed.
 */
export function typeLaunchTask(
  provider: Pick<CLIProvider, 'id' | 'taskTypedAfterLaunch' | 'typedTask'>,
  ptyProcess: pty.IPty,
  params: Pick<InteractiveCommandParams, 'prompt' | 'skills' | 'isSuperAgent'>,
  lost?: () => void,
): void {
  if (!provider.taskTypedAfterLaunch) return;
  const text = provider.typedTask?.(params) ?? '';
  if (!text) return;
  const settled = oweLaunchTask(ptyProcess);
  void typeTaskWhenUp(ptyProcess, text).finally(settled).then((outcome) => {
    if (outcome !== 'never-up' && outcome !== 'refused') return;
    console.warn(`[launch] ${provider.id}: the task was not typed in (${outcome})`);
    lost?.();
  });
}
