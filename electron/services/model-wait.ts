import { modelFailureOf, type ModelFailure } from '../core/model-failure';
import { oneTaskQueue, type QueuePause } from '../core/one-task';
import type { AgentStatus } from '../types';
import { envelopeValue } from '../utils/envelope-value';
import { twoZones } from '../utils/two-zones';
import type { ModelAddress } from './model-check';

/**
 * An agent's queue waits while its model does not answer (BAC-1245), paused as by hand, which the window shows. It goes
 * on with nothing paid for: its address answers (network), its account's reset is a minute past (limit), or an agent on
 * the same model and account has an answer (no reset known). Where nothing says so, or when the next task is cut too, it
 * goes on after a while, and its first task is the trial: 2 minutes, twice as long after each one cut, an hour at most.
 * What only a person ends (a key refused, a limit whose end is not known) is never tried: the pause says what to do.
 * One of the owner's model servers that refused is read too: while its list of models says it is down, nothing is tried.
 * An empty queue is not paused: what is sent next would wait where nothing shows it. The pause is this run's alone: a
 * restart ends the wait, and the queue comes back as any other, `Tars restarted`.
 */
interface Wait { agent: AgentStatus; since: number; pause?: QueuePause; failure: ModelFailure; resetAt?: number; tries: number; turn?: CutTurn }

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
  network: 'its model could not be reached', refused: "its model's server refused to answer",
  account: "its model's server refused its account or its key", limit: 'its account reached its limit',
};
/** What the pause says when only a person ends it. The window adds the time it began. */
const TO_DO: Partial<Record<ModelFailure, string>> = {
  account: "check its account or its key in Settings, then resume its queue: its model's server refused them",
  limit: 'resume its queue once its account has room again: it reached its limit',
};
const waits = new Map<string, Wait>();
/** How many times Tars let an agent go on by itself, with no answer since. */
const tries = new Map<string, number>();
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
  const resetAt = failure === 'limit' ? checks?.limitResetOf(agent, message, now) : undefined;
  if (!before && oneTaskQueue.queued(agent.id).length) oneTaskQueue.pause(agent.id, resetAt === undefined ? TO_DO[failure] ?? WHY[failure] : WHY[failure], now, true);
  // A pause of an earlier wait goes on under this one; anybody else's is left alone.
  const pause = before && waits.get(agent.id)?.pause !== before ? undefined : oneTaskQueue.pausedOf(agent.id);
  waits.set(agent.id, {
    agent, since: now, pause, failure, resetAt, tries: tries.get(agent.id) ?? 0,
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
    oneTaskQueue.pause(agent.id, WHY[wait.failure], now, true);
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
    if (wait.tries && !turn.down) {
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
  tries.set(agent.id, wait.tries + 1);
}

const modelOf = (a: AgentStatus) => JSON.stringify([a.provider ?? 'claude', a.model, a.claudeAccountId, a.endpointId]);

/** The agent received an answer of its model. */
export function modelAnswered(agent: AgentStatus, now: number = Date.now()): void {
  tries.delete(agent.id);
  for (const wait of [...waits.values()]) {
    wait.turn = cutTurn(wait);
    if (wait.agent.id === agent.id) release(wait);
    else if (!wait.tries && wait.resetAt === undefined && modelOf(wait.agent) === modelOf(agent)) goOn(wait, now);
  }
  tell();
}

/**
 * After a refusal, for an agent on one of the owner's model servers: false while its list of models says it is down, or
 * what the owner must do first. Undefined otherwise, and the delays decide: a list that reads does not say that an
 * overload is over, and no vendor says it for free.
 */
async function ownServerDown(agent: AgentStatus): Promise<false | string | undefined> {
  const read = agent.endpointId ? await checks?.modelReachable(agent).catch(() => undefined) : undefined;
  return read === true ? undefined : read;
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
      if (!wait.turn) tries.delete(id);
    }
    if (!wait.pause && !wait.turn) { release(wait); return; }
    // True: the model may answer. False: it does not. Undefined: nothing says so. Words: what the owner must do first.
    const up = wait.failure === 'network' ? await checks?.modelReachable(wait.agent).catch(() => false)
      : wait.failure === 'refused' ? await ownServerDown(wait.agent)
        : wait.resetAt !== undefined && now >= wait.resetAt + 60_000;
    if (waits.get(id) !== wait) return;
    wait.turn = cutTurn(wait);
    if (wait.pause && oneTaskQueue.pausedOf(id) !== wait.pause) wait.pause = undefined;
    if (!wait.pause && !wait.turn) return;
    if (up === false || typeof up === 'string') {
      if (up && wait.turn) {
        cuts.set(id, { why: WHY.network, error: up });
        giveUp(wait, { ...wait.turn, error: up }, now);
      } else if (wait.turn) Object.assign(wait.turn, { down: true, upAt: undefined });
    } else if ((up && (wait.turn || !wait.tries)) || now >= wait.since + Math.min(2 * 2 ** wait.tries, 60) * 60_000) {
      goOn(wait, now);
      return;
    }
    // What the owner must do first, while the read says so; the reason again once it no longer does.
    const reason = wait.failure === 'network' || wait.failure === 'refused' ? WHY[wait.failure] : wait.pause?.why;
    const why = typeof up === 'string' ? up : reason;
    if (!wait.pause || !why || why === wait.pause.why) return;
    oneTaskQueue.pause(id, why, wait.pause.since, true);
    wait.pause = oneTaskQueue.pausedOf(id);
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
