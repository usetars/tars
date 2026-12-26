import { agents } from '../core/agent-manager';
import { dialogShown } from '../core/agent-launch';
import { cliRunningIn } from '../core/agent-pty';
import { draftOf, fieldInUse, ptyProcesses, TYPING_PAUSE_MS, windowKeyAt, writeProgrammaticInput } from '../core/pty-manager';
import type { AgentStatus } from '../types';

/**
 * Types the one line that sends on an agent whose turn an outage cut (BAC-1254, services/model-wait.ts), only into a
 * field nobody uses: 'later' over a text begun, under somebody's keys, or into a menu or a question, whose answer its
 * Enter would be. A note that waits for the agent's rest does not hold it: that rest comes only once it goes on.
 * A note itself: the work is the cut turn's, so it hands none over (services/task-ledger.ts).
 */
export function typeAgain(agent: AgentStatus, line: string): 'typed' | 'later' | 'gone' {
  const terminal = agent.ptyId ? ptyProcesses.get(agent.ptyId) : undefined;
  if (agents.get(agent.id) !== agent || !terminal || !cliRunningIn(terminal)) return 'gone';
  if (dialogShown(agent, terminal)) return 'later';
  const use = fieldInUse(terminal);
  if (use && use.reason !== 'queued') return 'later';
  // Behind a waiting note, fieldInUse says no more of the field: read here.
  if (use) {
    const draft = draftOf(terminal);
    if (draft.state !== 'known' || draft.text || Date.now() - windowKeyAt(terminal) < TYPING_PAUSE_MS) return 'later';
  }
  return writeProgrammaticInput(terminal, `[Tars] ${line}`, true, { agentId: agent.id, from: 'Tars', sender: { kind: 'tars' }, note: true }) === 'refused' ? 'later' : 'typed';
}
