import { modelFailureOf, type ModelFailure } from '../core/model-failure';
import { oneTaskQueue, type QueuePause } from '../core/one-task';
import type { AgentStatus } from '../types';
import { envelopeValue } from '../utils/envelope-value';
import { twoZones } from '../utils/two-zones';
import type { ModelAddress } from './model-check';

/**
 * An agent's queue waits while its model does not answer (BAC-1245), paused as by hand, which the window shows. It goes
 * on with nothing paid for: its address answers (network), its account's reset is a minute past (limit), or an agent on
 * the same model and account has an answer (no reset known). By itself once: when the next task is cut too, only this agent's own answer,
 * or a person, lets it go on. An empty queue is not paused: what is sent next would wait where nothing shows it.
 */
interface Wait { agent: AgentStatus; pause?: QueuePause; failure: ModelFailure; resetAt?: number; tried: boolean; turn?: CutTurn }

/**
 * The turn an outage cut (BAC-1254): the agent stays at work, its task open under its id, and goes on by itself, once
 * an outage, when its address answers. Kept only while nothing began in its terminal since: a turn somebody opened, a
 * stop or a restart ends the wait. `down`: its address was read unreachable since the cut, which tells a new outage
 * from a request that fails while the address answers. `upAt`: it answers again, its terminal cannot take a line yet.
 */
interface CutTurn { since: number; ptyId?: string; startedAt?: string; error?: string; address: ModelAddress; down: boolean; upAt?: number }
/** What is done to the agents, handed over at startup: a line typed into a terminal, and who is told. */
interface Turns {
  goOn(agent: AgentStatus, line: string): 'typed' | 'later' | 'gone';
  /** The agent is in error after all. */
  failed(agent: AgentStatus): void;
  /** Agents went on, all of them at once: their names, and when the first was cut. */
  back(names: string[], since: number): void;
  changed(outages: ModelOutage[]): void;
}
/** An address that does not answer, and the agents that go on by themselves once it does. */
export interface ModelOutage { address: string; endpointId?: string; since: string; agents: Array<{ id: string; name: string }>; words: string }

const WHY: Record<ModelFailure, string> = {
  network: 'its model could not be reached', refused: "its model's server refused to answer", limit: 'its account reached its limit',
};
const waits = new Map<string, Wait>();
/** Agents whose queue Tars let go on by itself, with no answer since. */
const tried = new Set<string>();
/** The last turn of each agent that its model cut, with the error it left. */
const cuts = new Map<string, { why: string; error?: string }>();
/** What Tars reads for free (services/model-check.ts), handed over at startup. */
let checks: (Pick<typeof import('./model-check'), 'modelReachable' | 'limitResetOf'> & Partial<Pick<typeof import('./model-check'), 'modelAddressOf'>>) | undefined;
let turns: Turns | undefined;
/** Those that went on and are not announced yet. */
let resumed: Array<{ name: string; since: number }> = [];
let told = '[]';

/**
 * A turn ended in error: the queue waits when the model did not answer. A pause already set stays as it is. True when
 * an outage cut it and the agent goes on by itself: it is at work again, and not in error.
 */
export function modelFailed(agent: AgentStatus, kind: string | undefined, message: string | undefined, now: number = Date.now()): boolean {
  cuts.delete(agent.id);
  const failure = modelFailureOf(kind, message);
  if (!failure) return false;
  cuts.set(agent.id, { why: WHY[failure], error: agent.error });
  const address = failure === 'network' && turns ? checks?.modelAddressOf?.(agent) : undefined;
  const before = oneTaskQueue.pausedOf(agent.id);
  if (!address && (before || !oneTaskQueue.queued(agent.id).length)) return false;
  if (!before && oneTaskQueue.queued(agent.id).length) oneTaskQueue.pause(agent.id, WHY[failure], now);
  // A pause of an earlier wait goes on under this one; anybody else's is left alone.
  const pause = before && waits.get(agent.id)?.pause !== before ? undefined : oneTaskQueue.pausedOf(agent.id);
  waits.set(agent.id, {
    agent, pause, failure, tried: tried.has(agent.id),
    resetAt: failure === 'limit' ? checks?.limitResetOf(agent, message, now) : undefined,
    ...(address ? { turn: { since: now, ptyId: agent.ptyId, startedAt: agent.lastTurnStartedAt, error: agent.error, address, down: false } } : {}),
  });
  if (!address) return false;
  agent.status = 'running';
  agent.error = undefined;
  tell();
  return true;
}

/** The turn still cut, or undefined once somebody wrote to the agent, stopped it or restarted it. */
function cutTurn(wait: Wait | undefined): CutTurn | undefined {
  if (!wait?.turn) return undefined;
  const { agent, turn } = wait;
  return agent.status === 'running' && agent.ptyId === turn.ptyId && agent.lastTurnStartedAt === turn.startedAt ? turn : undefined;
}

/** Lifts the pause this wait set, and no other. */
function release(wait: Wait): void {
  const { id } = wait.agent;
  if (waits.get(id) === wait) waits.delete(id);
  if (wait.pause && oneTaskQueue.pausedOf(id) === wait.pause) oneTaskQueue.resume(id);
}

/** The turn does not go on: the agent is in error, as its CLI said, and what waits behind it stays held. */
function giveUp(wait: Wait, turn: CutTurn, now: number): void {
  const { agent } = wait;
  wait.turn = undefined;
  if (oneTaskQueue.queued(agent.id).length && !oneTaskQueue.pausedOf(agent.id)) {
    oneTaskQueue.pause(agent.id, WHY[wait.failure], now);
    wait.pause = oneTaskQueue.pausedOf(agent.id);
  }
  if (!wait.pause) waits.delete(agent.id);
  agent.status = 'error';
  agent.error = turn.error;
  turns?.failed(agent);
}

/** Somebody stops the turn an outage cut: true, and the agent no longer goes on by itself. False when it waits for none. */
export function stopWaiting(agent: AgentStatus, now: number = Date.now()): boolean {
  const wait = waits.get(agent.id);
  const turn = cutTurn(wait);
  if (!wait || !turn) return false;
  giveUp(wait, turn, now);
  tell();
  return true;
}

/** The model answers again: the turn it cut goes on first, then the queue behind it. */
function goOn(wait: Wait, now: number): void {
  const { agent, turn } = wait;
  if (turn && turns) {
    if (wait.tried && !turn.down) {
      // Cut again while its address answered: no outage, and sent on again it would be cut for good.
      giveUp(wait, turn, now);
      return;
    }
    turn.upAt ??= now;
    const went = turns.goOn(agent, `Your model could not be reached from ${twoZones(turn.since)} to ${twoZones(turn.upAt)}, and your last turn was cut there. `
      + 'Go on with your work where it stopped. What you had started may have taken effect: check it before you do it again.');
    if (went === 'later') return;
    wait.turn = undefined;
    if (went === 'typed') resumed.push({ name: agent.name || agent.id, since: turn.since });
  }
  release(wait);
  tried.add(agent.id);
}

const modelOf = (a: AgentStatus) => JSON.stringify([a.provider ?? 'claude', a.model, a.claudeAccountId, a.endpointId]);

/** The agent received an answer of its model. */
export function modelAnswered(agent: AgentStatus, now: number = Date.now()): void {
  tried.delete(agent.id);
  for (const wait of [...waits.values()]) {
    wait.turn = cutTurn(wait);
    if (wait.agent.id === agent.id) release(wait);
    else if (!wait.tried && wait.resetAt === undefined && modelOf(wait.agent) === modelOf(agent)) goOn(wait, now);
  }
  tell();
}

export async function checkModelWaits(now: number = Date.now()): Promise<void> {
  const before = resumed.length;
  await Promise.all([...waits.values()].map(async (wait) => {
    const { id } = wait.agent;
    wait.turn = cutTurn(wait);
    // Resumed or paused by somebody since, or nothing left to wait: no longer Tars's wait.
    if (wait.pause && (oneTaskQueue.pausedOf(id) !== wait.pause || !oneTaskQueue.queued(id).length)) {
      if (oneTaskQueue.pausedOf(id) === wait.pause) oneTaskQueue.resume(id);
      wait.pause = undefined;
      if (!wait.turn) tried.delete(id);
    }
    if (!wait.pause && !wait.turn) { release(wait); return; }
    if (wait.tried && !wait.turn) return;
    const back = wait.failure === 'network' ? await checks?.modelReachable(wait.agent).catch(() => false)
      : wait.resetAt !== undefined && now >= wait.resetAt + 60_000;
    if (waits.get(id) !== wait) return;
    const had = !!wait.turn;
    wait.turn = cutTurn(wait);
    if (back) {
      if (!had || wait.turn || !wait.tried) goOn(wait, now);
    } else if (wait.turn) Object.assign(wait.turn, { down: true, upAt: undefined });
  }));
  tell();
  if (before && resumed.length === before) {
    turns?.back(resumed.map((r) => r.name), Math.min(...resumed.map((r) => r.since)));
    resumed = [];
  }
}

/** Each address that does not answer, since when, and the agents that go on by themselves once it does. */
export function modelOutages(): ModelOutage[] {
  const byAddress = new Map<string, { turn: CutTurn; endpointId?: string; since: number; agents: ModelOutage['agents'] }>();
  for (const wait of waits.values()) {
    const turn = cutTurn(wait);
    if (!turn || turn.upAt !== undefined) continue;
    const one = byAddress.get(turn.address.key) ?? { turn, endpointId: wait.agent.endpointId, since: turn.since, agents: [] };
    one.since = Math.min(one.since, turn.since);
    one.agents.push({ id: wait.agent.id, name: wait.agent.name || wait.agent.id });
    byAddress.set(turn.address.key, one);
  }
  return [...byAddress.values()].map(({ turn, endpointId, since, agents }) => ({
    address: turn.address.name, ...(endpointId ? { endpointId } : {}), since: new Date(since).toISOString(), agents,
    words: `${envelopeValue(turn.address.name)} cannot be reached since ${twoZones(since)}: `
      + (agents.length === 1 ? '1 agent waits, and goes on by itself once it answers' : `${agents.length} agents wait, and go on by themselves once it answers`),
  }));
}

function tell(): void {
  const outages = modelOutages();
  const now = JSON.stringify(outages);
  if (now === told) return;
  told = now;
  turns?.changed(outages);
}

/** What an agent an outage cut waits for, shown in place of its task; undefined for any other agent. */
export function outageLine(agent: Pick<AgentStatus, 'id'>): string | undefined {
  const turn = cutTurn(waits.get(agent.id));
  if (!turn) return undefined;
  return turn.upAt === undefined
    ? `Waiting for the network since ${twoZones(turn.since)}: goes on by itself once its model answers`
    : 'Its model answers again: goes on by itself once the text or the question in its terminal is dealt with';
}

/** What whoever handed the agent its task is told of a turn its model cut; undefined for any other end. */
export function workCut(agent: AgentStatus): string | undefined {
  const cut = cuts.get(agent.id);
  if (!cut || cut.error !== agent.error) return undefined;
  const waiting = oneTaskQueue.pausedOf(agent.id) ? oneTaskQueue.queued(agent.id).length : 0;
  return `${cut.why} (${envelopeValue(cut.error ?? '')})`
    + (waiting ? `. ${waiting} more wait${waiting === 1 ? 's' : ''} in its queue, paused until its model answers or agent_queue resumes it` : '');
}

export function startModelWait(read: typeof checks, act?: Turns): void {
  checks = read;
  turns = act;
  setInterval(() => { void checkModelWaits(); }, 30_000).unref();
}
