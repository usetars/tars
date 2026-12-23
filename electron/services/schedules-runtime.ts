import { agents, agentsLoadFailure } from '../core/agent-manager';
import { oneTaskQueue } from '../core/one-task';
import { isQuitting } from '../core/quit-state';
import { privatePath } from '../constants';
import { host } from '../host/host';
import { HERMES_DEFAULT_PORT, resolveHermesBaseUrl, type HermesConnection } from '../types/hermes';
import { broadcastToAllWindows } from '../utils/broadcast';
import { envelopeValue } from '../utils/envelope-value';
import { runScheduledTask } from './api-routes/agent-routes';
import { tellOrchestratorAsTars } from './api-routes/kanban-routes';
import { fetchHermesCrons } from './hermes-client';
import { configuredHermesConnection } from './hermes-config';
import { createSchedules, type HermesRead, type Schedules } from './schedules';

/**
 * What services/schedules.ts runs on in Tars: its file in ~/.tars-private, the fleet, the hand-over every task takes, and
 * Hermes's list, read only. The hours are looked at each minute, as Tars opens, and when the computer wakes.
 */

/** Each minute; an E2E run may ask for a shorter period (DOROTHY_SCHEDULES_EVERY_MS, under DOROTHY_E2E only, 200 ms at least). */
export function lookEveryMs(env: Record<string, string | undefined>): number {
  const asked = Number(env.DOROTHY_SCHEDULES_EVERY_MS);
  return env.DOROTHY_E2E === '1' && env.DOROTHY_SCHEDULES_EVERY_MS?.trim() && Number.isFinite(asked) && asked >= 200 ? asked : 60_000;
}

/** Which Hermes a connection reaches. Over ssh the port is this computer's, the same for every host: the host names it. */
export function hermesAddress(conn: HermesConnection): string {
  if (conn.mode === 'ssh' && conn.ssh) return `ssh://${conn.ssh.user}@${conn.ssh.host}:${conn.ssh.port ?? 22}/${conn.ssh.remotePort ?? HERMES_DEFAULT_PORT}`;
  return `${resolveHermesBaseUrl(conn)}${conn.org ? `#${conn.org}` : ''}`;
}

/** Hermes's list out of its answer: undefined when it is no list, which is never an empty one. */
function jobsIn(body: unknown): unknown[] | undefined {
  if (Array.isArray(body)) return body;
  const held = body && typeof body === 'object' ? body as Record<string, unknown> : {};
  return (['jobs', 'items', 'results'] as const).map((key) => held[key]).find(Array.isArray) as unknown[] | undefined;
}

export async function readHermesSchedules(): Promise<HermesRead> {
  const configured = configuredHermesConnection();
  if (!configured) return { error: 'Hermes is not set up in Tars.' };
  if ('unusable' in configured) return { error: configured.unusable };
  const answer = await fetchHermesCrons(configured.conn);
  if (!answer.success) return { error: answer.error };
  const jobs = jobsIn(answer.jobs);
  return jobs ? { address: hermesAddress(configured.conn), jobs } : { error: 'Hermes answered something other than its list of tasks.' };
}

let live: Schedules | undefined;
/** Why no task starts at its hour in this run of Tars, when none does. */
let held: string | undefined;
let timer: ReturnType<typeof setInterval> | undefined;
let unwatchPower: (() => void) | undefined;

export function schedules(): Schedules {
  live ??= createSchedules({
    file: privatePath('schedules.json'),
    now: Date.now,
    agentName: (id) => {
      const agent = agents.get(id);
      // A chat's runner is its chat's: it takes what is written there, and nothing else.
      return agent && agent.kind !== 'chat' ? agent.name || agent.id : undefined;
    },
    give: runScheduledTask,
    readHermes: readHermesSchedules,
    closing: isQuitting,
    tellLead: async (agentId, { name, why, at }) => {
      const agent = agents.get(agentId);
      if (!agent) return true;
      // The names and the reason are quoted, a quote inside them written out: Tars's own words are the rest of it. The
      // hour, since the note may wait for the orchestrator's rest, and the user resume the task meanwhile.
      const told = await tellOrchestratorAsTars(agent.projectPath, `The scheduled task ${envelopeValue(name)} of ${envelopeValue(agent.name || agent.id)} paused itself at ${new Date(at).toISOString().slice(0, 16)}Z: `
        + `it starts no more until the user resumes it in Tars's window. Why: ${envelopeValue(Array.from(why).slice(0, 500).join(''))}. You decide whether they need to hear of it.`);
      return told === 'typed' || told === 'no-orchestrator';
    },
    heldUp: (id) => (oneTaskQueue.pausedOf(id) ? 'Its agent\'s queue is paused: resume it for the task to go in.' : undefined),
    changed: () => broadcastToAllWindows('schedules:changed', scheduleList()),
  });
  return live;
}

/** What the window shows: the tasks, and why none starts, when that is so. */
export function scheduleList(): ReturnType<Schedules['list']> {
  const list = schedules().list();
  const problem = list.problem ?? held ?? (agentsLoadFailure() ? 'Tars could not read your agents, so no scheduled task starts.' : undefined);
  return { ...list, ...(problem ? { problem } : {}) };
}

/** `safeMode`: Tars closed abruptly several times in a row, and starts nothing by itself. What is missed is caught up at the next start. */
export function startScheduleWatch(safeMode: boolean): void {
  if (timer) return;
  if (safeMode) {
    held = 'Tars started in safe mode, so no scheduled task starts until Tars is opened again.';
    return;
  }
  // With the agents unread, each task's would read as removed.
  const look = () => { if (!agentsLoadFailure()) schedules().look(); };
  timer = setInterval(look, lookEveryMs(process.env));
  timer.unref?.();
  const power = host().power;
  power?.on('resume', look);
  unwatchPower = () => { power?.removeListener('resume', look); };
  look();
}

export function stopScheduleWatch(): void {
  if (timer) clearInterval(timer);
  timer = undefined;
  unwatchPower?.();
  unwatchPower = undefined;
}
