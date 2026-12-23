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
  host().handle('schedules:list', () => scheduleList());
  host().handle('schedules:create', (_e, input: unknown) => schedules().create(input));
  host().handle('schedules:update', (_e, input: unknown) => schedules().update(input));
  host().handle('schedules:pause', (_e, id: unknown) => schedules().pause(id));
  host().handle('schedules:resume', (_e, id: unknown) => schedules().resume(id));
  host().handle('schedules:runNow', (_e, id: unknown) => schedules().runNow(id));
  host().handle('schedules:remove', (_e, id: unknown) => schedules().remove(id));
  host().handle('schedules:fromHermes', () => schedules().fromHermes());
  host().handle('schedules:takeOver', (_e, input: unknown) => schedules().takeOver(input));
}
