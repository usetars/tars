import { saveAgents } from '../core/agent-manager';
import { endWorkerRequests } from '../core/task-requests';
import type { AgentStatus } from '../types';
import { lastInterruptAt } from './agent-truth';
import { liveTaskLedger } from './task-ledger';

/**
 * A steer by the worker's project's orchestrator, through another asker's work
 * (BAC-913): noted before its Esc, and acted on only once the transcript
 * records the interrupt. Three readers may see that record first: the route
 * that pressed the Esc, the watch of interrupted turns and the follow of a
 * delegated task (which both put the agent at rest, told as "has finished its
 * turn"). Each asks here, so the asker is told once, by whom and why, and
 * never of an interrupt that did not take.
 */
interface Steer {
  /** The steer's own sender: its own work in hand is not told to it. */
  byId: string;
  by: string;
  reason: string;
  /** The work in hand at the Esc. */
  link: { agentId: string; taskRef?: string };
  /** The interrupt it made is dated between these: a person's Esc later is not its own. */
  from: number;
  until: number;
}

const steers = new Map<string, Steer>();

const sameWork = (a: Steer['link'], b: Steer['link']) => a.agentId === b.agentId && a.taskRef === b.taskRef;

/** Noted right before the Esc. A second steer of the same work, crossing the first, leaves the first's words. */
export function noteSteer(worker: AgentStatus, steer: { byId: string; by: string; reason: string }, times: { slackMs: number; withinMs: number }): void {
  const link = worker.requestedBy;
  if (!link) return;
  const now = Date.now();
  const before = steers.get(worker.id);
  if (before && now <= before.until && sameWork(before.link, link)) return;
  steers.set(worker.id, { ...steer, link: { agentId: link.agentId, ...(link.taskRef ? { taskRef: link.taskRef } : {}) }, from: now - times.slackMs, until: now + times.withinMs });
}

/** The orchestrator's steer an interrupt recorded at `cut` is, if it is one. */
export function steerOf(workerId: string, cut: number | undefined): { by: string; reason: string } | undefined {
  const steer = steers.get(workerId);
  return steer && cut !== undefined && cut >= steer.from && cut <= steer.until ? steer : undefined;
}

/**
 * The steer took: the work it cut is ended and its asker told, once. False
 * when no steer did, or when that work was over already. The work cut is the
 * one in hand at the Esc, or the next asker's when its turn began in between.
 * The requests queued behind it stay.
 */
export function endSteeredWork(worker: AgentStatus): boolean {
  const steer = steers.get(worker.id);
  const link = worker.requestedBy;
  if (!steer || !link || link.agentId === steer.byId) return false;
  const cut = lastInterruptAt(worker);
  if (cut === undefined || !steerOf(worker.id, cut)) return false;
  const began = Date.parse(worker.lastTurnStartedAt ?? '');
  if (!sameWork(link, steer.link) && !(began >= steer.from && began <= cut)) return false;
  const keep = new Set((worker.taskQueue ?? []).map(r => r.ref).filter(ref => ref !== link.taskRef));
  endWorkerRequests(worker, 'steered', { withLinked: true, keep, by: steer.by, reason: steer.reason });
  // Its task in the ledger too, now: left open, the steer's own turn joined it, and a delegated one's follow then put
  // the agent at rest under that turn (runInTerminal).
  liveTaskLedger()?.stateChanged({ id: worker.id, status: 'stopped' });
  saveAgents();
  return true;
}
