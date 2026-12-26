import { modelFailureOf, type ModelFailure } from '../core/model-failure';
import { oneTaskQueue, type QueuePause } from '../core/one-task';
import type { AgentStatus } from '../types';
import { envelopeValue } from '../utils/envelope-value';

/**
 * An agent's queue waits while its model does not answer (BAC-1245), paused as by hand, which the window shows. It goes
 * on with nothing paid for: its address answers (network), its account's reset is a minute past (limit), or an agent on
 * the same model and account has an answer (no reset known). Where nothing says so, or when the next task is cut too, it
 * goes on after a while, and its first task is the trial: 2 minutes, twice as long after each one cut, an hour at most.
 * What only a person ends (a key refused, a limit whose end is not known) is never tried: the pause says what to do.
 * An empty queue is not paused: what is sent next would wait where nothing shows it.
 */
interface Wait { agent: AgentStatus; pause: QueuePause; failure: ModelFailure; resetAt?: number; tries: number }
const WHY: Record<ModelFailure, string> = {
  network: 'its model could not be reached', refused: "its model's server refused to answer",
  account: "its model's server refused its account or its key", limit: 'its account reached its limit',
};
/** What the pause says when only a person ends it. The window adds the time it began. */
const TO_DO: Partial<Record<ModelFailure, string>> = {
  account: "check its account or its key in Settings, then resume its queue: its model's server refused them",
  limit: 'resume its queue once its account has room again: it reached its limit',
};
const waits = new Map<string, Wait>();
/** How many times Tars let an agent's queue go on by itself, with no answer since. */
const tries = new Map<string, number>();
/** The last turn of each agent that its model cut, with the error it left. */
const cuts = new Map<string, { why: string; error?: string }>();
/** What Tars reads for free (services/model-check.ts), handed over at startup. */
let checks: Pick<typeof import('./model-check'), 'modelReachable' | 'limitResetOf'> | undefined;

/** A turn ended in error: the queue waits when the model did not answer. A pause already set stays as it is. */
export function modelFailed(agent: AgentStatus, kind: string | undefined, message: string | undefined, now: number = Date.now()): void {
  cuts.delete(agent.id);
  const failure = modelFailureOf(kind, message);
  if (!failure) return;
  cuts.set(agent.id, { why: WHY[failure], error: agent.error });
  if (!oneTaskQueue.queued(agent.id).length || oneTaskQueue.pausedOf(agent.id)) return;
  const resetAt = failure === 'limit' ? checks?.limitResetOf(agent, message, now) : undefined;
  oneTaskQueue.pause(agent.id, resetAt === undefined ? TO_DO[failure] ?? WHY[failure] : WHY[failure], now);
  waits.set(agent.id, { agent, pause: oneTaskQueue.pausedOf(agent.id)!, failure, resetAt, tries: tries.get(agent.id) ?? 0 });
}

/** Lifts the pause this wait set, and no other. */
function goOn(wait: Wait): void {
  if (waits.get(wait.agent.id) === wait) waits.delete(wait.agent.id);
  if (oneTaskQueue.pausedOf(wait.agent.id) === wait.pause) oneTaskQueue.resume(wait.agent.id);
}

function tryAgain(wait: Wait): void {
  goOn(wait);
  tries.set(wait.agent.id, wait.tries + 1);
}

const modelOf = (a: AgentStatus) => JSON.stringify([a.provider ?? 'claude', a.model, a.claudeAccountId, a.endpointId]);

/** The agent received an answer of its model. */
export function modelAnswered(agent: AgentStatus): void {
  tries.delete(agent.id);
  for (const wait of [...waits.values()]) {
    if (wait.agent.id === agent.id) goOn(wait);
    else if (!wait.tries && wait.resetAt === undefined && modelOf(wait.agent) === modelOf(agent)) tryAgain(wait);
  }
}

export async function checkModelWaits(now: number = Date.now()): Promise<void> {
  await Promise.all([...waits.values()].map(async (wait) => {
    const { id } = wait.agent;
    // Resumed or paused by somebody since, or nothing left to wait: no longer Tars's wait.
    if (oneTaskQueue.pausedOf(id) !== wait.pause || !oneTaskQueue.queued(id).length) { goOn(wait); tries.delete(id); return; }
    // True: the model may answer. False: it does not. Undefined: nothing says so. Words: what the owner must do first.
    const up = wait.failure === 'network' ? await checks?.modelReachable(wait.agent).catch(() => false)
      : wait.resetAt !== undefined ? now >= wait.resetAt + 60_000
        : wait.failure === 'refused' ? undefined : false;
    if (waits.get(id) !== wait || oneTaskQueue.pausedOf(id) !== wait.pause) return;
    if (up === false || typeof up === 'string') {
      const why = up || (wait.failure === 'network' ? WHY.network : wait.pause.why);
      if (why === wait.pause.why) return;
      oneTaskQueue.pause(id, why, wait.pause.since);
      wait.pause = oneTaskQueue.pausedOf(id)!;
      return;
    }
    if ((up && !wait.tries) || now >= wait.pause.since + Math.min(2 * 2 ** wait.tries, 60) * 60_000) tryAgain(wait);
  }));
}

/** What whoever handed the agent its task is told of a turn its model cut; undefined for any other end. */
export function workCut(agent: AgentStatus): string | undefined {
  const cut = cuts.get(agent.id);
  if (!cut || cut.error !== agent.error) return undefined;
  const waiting = oneTaskQueue.pausedOf(agent.id) ? oneTaskQueue.queued(agent.id).length : 0;
  return `${cut.why} (${envelopeValue(cut.error ?? '')})`
    + (waiting ? `. ${waiting} more wait${waiting === 1 ? 's' : ''} in its queue, paused until its model answers or agent_queue resumes it` : '');
}

export function startModelWait(read: typeof checks): void {
  checks = read;
  setInterval(() => { void checkModelWaits(); }, 30_000).unref();
}
