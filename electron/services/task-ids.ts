import { oneTaskQueue } from '../core/one-task';
import { isTaskRef } from '../core/task-requests';
import { liveTaskLedger } from './task-ledger';

/**
 * A task has two ids (BAC-1109): the short one Tars types in the agent's terminal and gives with a task that waits
 * (core/task-requests.ts), and the task ledger's own. Every route that is given a task's id reads it here, so both lead
 * to the same task for as long as the ledger keeps it. A task the caller may not read is no task to them: neither id
 * finds it, and the queue is not looked at for it either.
 */
export type TaskIds =
  /** `ref`: the short id; `taskId`: the ledger's, once the task started. Neither: no task the caller may know of. */
  | { ref?: string; taskId?: string; several?: undefined }
  /** One short id, several tasks: which one is the caller's to say, by its long id. */
  | { several: string[] };

/**
 * `reads`: whether the caller may know of a task of that agent, asked by that requester. No other task is looked at,
 * and no task the caller may not read is returned, by either id: the answer is the same as for an id no task has.
 */
export function taskIdsOf(id: string, reads: (agentId: string, requesterId: string | null) => boolean): TaskIds {
  const ledger = liveTaskLedger();
  if (!isTaskRef(id)) {
    const task = ledger?.task(id);
    return task && reads(task.agentId, task.requesterAgentId) ? { ...(task.ref ? { ref: task.ref } : {}), taskId: id } : {};
  }
  const known = oneTaskQueue.lookup(id);
  const knownReads = !!known && reads(known.task.agentId, known.task.requesterId ?? null);
  const found = (ledger?.tasksOfRef(id) ?? []).filter((t) => reads(t.agentId, t.requesterAgentId));
  // A task still waiting in its agent's queue is the one asked for, before any older task the ledger keeps under the
  // same short id. Once it started from the queue, its ledger task is one of the ledger's own: several are refused.
  if (knownReads) {
    if (known.state === 'started') {
      const ids = [...new Set([known.taskId, ...found.map((t) => t.id)])];
      return ids.length > 1 ? { several: ids } : { ref: id, taskId: known.taskId };
    }
    if (found.length > 1) return { several: found.map((t) => t.id) };
    return { ref: id };
  }
  if (found.length > 1) return { several: found.map((t) => t.id) };
  if (found.length === 1) return { ref: id, taskId: found[0].id };
  return known ? {} : { ref: id };
}

export function severalTasksText(id: string, several: readonly string[]): string {
  return `${several.length} tasks have the short id ${id}: ${several.join(', ')}. Ask again with the one you mean.`;
}
