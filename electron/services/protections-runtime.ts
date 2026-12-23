import { privatePath } from '../constants';
import { broadcastToAllWindows } from '../utils/broadcast';
import { getAppSettings } from './app-settings';
import { logPermission, permissionHoldMs } from './permission-asks';
import { createProtections, type Decided, type Policy, type Protections } from './protection-asks';

/**
 * The two protections in the running app (BAC-1134; protection-asks.ts decides): made once at Tars's start, answered
 * by the window's own channels, ended with the agent and with Tars.
 *
 * The answers are kept where no agent is handed them, and read at the start only, as the owner's switches are: what
 * writes the file while Tars runs is no answer. No API route answers a question or takes an answer back.
 */
export const PROTECTIONS_FILE = privatePath('protections.json');

/** The owner's two choices (Policy), not made yet: until they are, the ones that ask most. */
const POLICY: Policy = {};

const BY: Record<Decided['by'], string> = { person: 'the user', kept: 'an answer the user kept', delay: 'the delay' };

let held: Protections | undefined;

/** Tars's start (host/engine.ts), before any agent is loaded or launched. */
export function loadProtections(): void {
  held = createProtections({
    file: PROTECTIONS_FILE,
    policy: () => POLICY,
    holdMs: () => permissionHoldMs(getAppSettings()),
    changed: () => broadcastToAllWindows('protections:changed'),
    decided: register,
  });
}

/** In the register of decisions, which every agent can read: how many it goes to, never who, nor what it says. */
function register(d: Decided): void {
  const [tool, what] = d.about === 'hooks'
    ? ["the folder's hooks", `${d.count} in ${d.project}`]
    : [`mcp__${d.server}__${d.tool}`, `${d.kind}, ${d.to.length} named to receive it`];
  for (const agentId of d.agentIds) logPermission(undefined, agentId, tool, d.decision, BY[d.by], what);
}

export function protections(): Protections {
  if (!held) throw new Error('The protections are used before they are loaded');
  return held;
}

/** The agent stopped or was removed: nothing it waited for runs. */
export function endProtectionAsksOf(agentId: string): void {
  held?.agentEnded(agentId);
}

/** The quit. */
export function endProtections(): void {
  held?.close();
}

/** The window's channels. `protections:changed` is pushed with nothing: the window reads the questions again. */
export function registerProtectionHandlers(ipc: { handle(channel: string, listener: (event: unknown, ...args: unknown[]) => unknown): void }): void {
  ipc.handle('protections:questions', () => protections().questions());
  ipc.handle('protections:answer', (_event, id, said, print) => {
    const r = protections().answer(typeof id === 'string' ? id : '', said, print);
    return r.ok ? { success: true } : { success: false, code: r.code, error: r.error };
  });
  ipc.handle('protections:kept', () => protections().kept());
  ipc.handle('protections:forget', (_event, id) => ({ success: typeof id === 'string' && protections().forget(id) }));
}
