import { modelFailureOf, type ModelFailure } from '../core/model-failure';
import { oneTaskQueue, type QueuePause } from '../core/one-task';
import type { AgentStatus } from '../types';
import { envelopeValue } from '../utils/envelope-value';

/**
 * An agent's queue waits while its model does not answer (BAC-1245), paused as by hand, which the window shows. It goes
 * on with nothing paid for: its address answers (network), its account's reset is a minute past (limit), or an agent on
 * the same model and account has an answer (no reset known). By itself once: when the next task is cut too, only this agent's own answer,
 * or a person, lets it go on. An empty queue is not paused: what is sent next would wait where nothing shows it.
 */
interface Wait { agent: AgentStatus; pause: QueuePause; failure: ModelFailure; resetAt?: number; tried: boolean }
const WHY: Record<ModelFailure, string> = {
  network: 'its model could not be reached', refused: "its model's server refused to answer", limit: 'its account reached its limit',
};
const waits = new Map<string, Wait>();
/** Agents whose queue Tars let go on by itself, with no answer since. */
const tried = new Set<string>();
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
  oneTaskQueue.pause(agent.id, WHY[failure], now);
  waits.set(agent.id, {
    agent, pause: oneTaskQueue.pausedOf(agent.id)!, failure, tried: tried.has(agent.id),
    resetAt: failure === 'limit' ? checks?.limitResetOf(agent, message, now) : undefined,
  });
}

/** Lifts the pause this wait set, and no other. */
function goOn(wait: Wait): void {
  if (waits.get(wait.agent.id) === wait) waits.delete(wait.agent.id);
  if (oneTaskQueue.pausedOf(wait.agent.id) === wait.pause) oneTaskQueue.resume(wait.agent.id);
}

const modelOf = (a: AgentStatus) => JSON.stringify([a.provider ?? 'claude', a.model, a.claudeAccountId, a.endpointId]);

/** The agent received an answer of its model. */
export function modelAnswered(agent: AgentStatus): void {
  tried.delete(agent.id);
  for (const wait of [...waits.values()]) {
    if (wait.agent.id === agent.id) goOn(wait);
    else if (!wait.tried && wait.resetAt === undefined && modelOf(wait.agent) === modelOf(agent)) { goOn(wait); tried.add(wait.agent.id); }
  }
}

export async function checkModelWaits(now: number = Date.now()): Promise<void> {
  await Promise.all([...waits.values()].map(async (wait) => {
    const { id } = wait.agent;
    // Resumed or paused by somebody since, or nothing left to wait: no longer Tars's wait.
    if (oneTaskQueue.pausedOf(id) !== wait.pause || !oneTaskQueue.queued(id).length) { goOn(wait); tried.delete(id); return; }
    if (wait.tried) return;
    const back = wait.failure === 'network' ? await checks?.modelReachable(wait.agent).catch(() => false)
      : wait.resetAt !== undefined && now >= wait.resetAt + 60_000;
    if (back && waits.get(id) === wait) { goOn(wait); tried.add(id); }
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
