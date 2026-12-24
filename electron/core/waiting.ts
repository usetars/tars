/**
 * Whether an agent is stopped on a question from its CLI (a permission, an
 * AskUserQuestion, a choice, a sign-in prompt) rather than resting at its
 * prompt. `waiting` on the idle prompt is Claude Code's word for a CLI at rest:
 * it has no reason, or the reason `idle`, and waits on nobody.
 */
export function isWaitingOnAnswer(agent: { status?: string; waitingReason?: string }): boolean {
  return agent.status === 'waiting' && !!agent.waitingReason && agent.waitingReason !== 'idle';
}

/** The states of one rest, whose clock is `restSince`: idle, completed, or waiting on the idle prompt. */
export function isRest(status: string | undefined, waitingReason: string | undefined): boolean {
  return status === 'idle' || status === 'completed' || (status === 'waiting' && waitingReason === 'idle');
}
