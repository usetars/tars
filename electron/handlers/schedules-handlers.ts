import type { Caller } from '../host/engine-host';
import { host } from '../host/host';
import { scheduleList, schedules } from '../services/schedules-runtime';

/**
 * The window's hold on Tars's own schedules (3.0.0, services/schedules.ts). Only the window makes, changes or starts one:
 * no route of the API and no MCP tool does, since a schedule is work given to an agent with nobody there.
 *
 * schedules:list                                       -> { schedules, problem? }
 * schedules:create({ name, text, agentId, rule, timeZone }) -> { success: true, id } | { success: false, error }
 * schedules:update({ id, ...what changes })            -> { success } | { success: false, error }
 * schedules:pause, resume, runNow, remove (id)         -> the same
 * schedules:fromHermes                                 -> { success: true, jobs } | { success: false, error }, read only
 * schedules:takeOver({ jobId, agentId, timeZone })     -> as create; paused until Hermes says the task is stopped there
 * schedules:changed (pushed)                           -> as list
 */
export function registerSchedulesHandlers(): void {
  const refusal = 'Only Tars\'s own window reads or changes the scheduled tasks.';
  /** Refused to anything but Tars's own window: a page inside it, or another window. */
  const owner = <T,>(e: Caller, act: () => T): T | { success: false; error: string } => (
    host().fromOwner(e) ? act() : { success: false, error: refusal });
  host().handle('schedules:list', (e) => (host().fromOwner(e) ? scheduleList() : { schedules: [], problem: refusal }));
  host().handle('schedules:create', (e, input: unknown) => owner(e, () => schedules().create(input)));
  host().handle('schedules:update', (e, input: unknown) => owner(e, () => schedules().update(input)));
  host().handle('schedules:pause', (e, id: unknown) => owner(e, () => schedules().pause(id)));
  host().handle('schedules:resume', (e, id: unknown) => owner(e, () => schedules().resume(id)));
  host().handle('schedules:runNow', (e, id: unknown) => owner(e, () => schedules().runNow(id)));
  host().handle('schedules:remove', (e, id: unknown) => owner(e, () => schedules().remove(id)));
  host().handle('schedules:fromHermes', (e) => owner(e, () => schedules().fromHermes()));
  host().handle('schedules:takeOver', (e, input: unknown) => owner(e, () => schedules().takeOver(input)));
}
