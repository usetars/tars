import { oneTaskQueue } from '../core/one-task';
import { isTaskRef } from '../core/task-requests';
import { liveTaskLedger } from './task-ledger';

/**
 * A task has two ids (BAC-1109): the short one Tars types in the agent's terminal and gives with a task that waits
 * (core/task-requests.ts), and the task ledger's own. Every route that is given a task's id reads it here, so both lead
 * to the same task for as long as the ledger keeps it.
 */
export type TaskIds =
  /** `ref`: the short id; `taskId`: the ledger's, once the task started. Neither: no task the caller may know of. */
  | { ref?: string; taskId?: string; several?: undefined }
  /** One short id, several tasks: which one is the caller's to say, by its long id. */
  | { several: string[] };

/** `reads`: whether the caller may know of a task of that agent, asked by that requester. No other task is looked at. */
export function taskIdsOf(id: string, reads: (agentId: string, requesterId: string | null) => boolean): TaskIds {
  const ledger = liveTaskLedger();
  if (!isTaskRef(id)) {
    const task = ledger?.task(id);
    return task && reads(task.agentId, task.requesterAgentId) ? { ...(task.ref ? { ref: task.ref } : {}), taskId: id } : {};
  }
  // The queue knows it: the task it was last given to, whatever the ledger keeps. The route applies its own right.
  const known = oneTaskQueue.lookup(id);
  if (known) return { ref: id, ...(known.state === 'started' ? { taskId: known.taskId } : {}) };
  const found = (ledger?.tasksOfRef(id) ?? []).filter((t) => reads(t.agentId, t.requesterAgentId));
  if (found.length > 1) return { several: found.map((t) => t.id) };
  return { ref: id, ...(found.length ? { taskId: found[0].id } : {}) };
}

export function severalTasksText(id: string, several: readonly string[]): string {
  return `${several.length} tasks have the short id ${id}: ${several.join(', ')}. Ask again with the one you mean.`;
}
