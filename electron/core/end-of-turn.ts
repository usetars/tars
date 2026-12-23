import { getProvider } from '../providers';
import type { AgentStatus } from '../types';

/**
 * Providers whose interactive session never leaves `running`.
 *
 * amp has no native hooks and no session log Tars reads, so its status only
 * changes when the process exits: a queue that waits for it to be at rest
 * would never drain. codex's, pi's and opencode's turns are read from their
 * own session log, session file or database and posted as hooks would be
 * (services/codex-sessions.ts, pi-sessions.ts, opencode-sessions.ts), so they
 * do end their turns. Read from the provider's own hook configuration rather
 * than a list written out here, so a provider that gains hooks stops being an
 * exception on the day it gains them, not on the day someone remembers.
 *
 * Here in core, beside the one-task rule that reads it too (core/one-task.ts);
 * the room's bus reads it through services/bus-store.ts.
 */
/**
 * Whether this CLI tells Tars its turns as Claude Code does: SessionStart,
 * UserPromptSubmit with the prompt it runs, Stop, StopFailure, the permission
 * dialog, and a transcript Tars reads its answer, tokens and resume from.
 * claude and the providers that run it; Qwen Code, which fires the same hooks
 * with the same fields (measured on 0.25.2, services/qwen-code.ts).
 */
/**
 * Whether this CLI's terminal is typed into only at rest (the Audit's M1 and L6 on #871): agy draws its permission
 * questions within a turn, and a message typed while one is drawn would answer it for the user. Two of them are
 * measured and recognised since 2.1.0 (agyDialogOnScreen, core/terminal-mirror.ts), a file created and a command; the
 * others it may have are not. So nothing is typed into an agy terminal during a turn, by any path: the terminals' writer waits for the
 * turn's end (pty-manager.ts, setRestOnlyProbe, wired in agent-manager.ts), and /dispatch and /message take `auto` as
 * `queue`. Until every question it draws is measured and recognised.
 */
export function typedOnlyAtRest(agent: Pick<AgentStatus, 'provider'>): boolean {
  return agent.provider === 'antigravity' || agent.provider === 'kilo';
}

export function hasClaudeHooks(agent: Pick<AgentStatus, 'provider'>): boolean {
  try {
    const provider = getProvider(agent.provider);
    return provider.binaryName === 'claude' || provider.id === 'qwen-code';
  } catch {
    return false;
  }
}

export function resetHooksHeard(agent: Pick<AgentStatus, 'provider'> & { hooksHeard?: boolean }): void {
  if (agent.provider === 'grok') agent.hooksHeard = false;
}

export function hasEndOfTurn(agent: Pick<AgentStatus, 'provider'> & { hooksHeard?: boolean }): boolean {
  try {
    if (agent.provider === 'grok') return agent.hooksHeard === true;
    const hooks = getProvider(agent.provider).getHookConfig();
    // Or its turns reach Tars by another way: codex's session log, pi's session file or opencode's database.
    return hooks.supportsNativeHooks || hooks.turnsReported === true;
  } catch {
    return false;
  }
}
