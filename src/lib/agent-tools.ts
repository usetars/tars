import type { AgentTools } from '@/types/electron';

/**
 * The agents whose tools are not known to work after Tars was away, for whatever shows an agent.
 *
 * The shape of useMessagesWaiting, for the same reasons: one subscription for the window, one read at the start because
 * the event only reaches a window that was already listening, and an agent an event has spoken for keeps that answer over
 * a read that lands after it. The states are electron/services/tools-come-back.ts's, the same words for every CLI.
 */
export interface ShownTools {
  state: AgentTools['state'];
  /** Whether main offers to act on it now. */
  button: boolean;
  /** Its CLI has no command that brings its tools back: only a restart does. */
  restart: boolean;
  /** A press is on its way. */
  busy: boolean;
  /** Why the restart did not happen, in main's words. */
  failed?: string;
}

const LINE: Record<AgentTools['state'], string> = {
  waiting: 'Tools coming back',
  cut: 'Tools cut off',
  unknown: 'Tools not answering yet',
};

export const toolsLine = (tools: ShownTools): string => tools.failed ?? LINE[tools.state];

/** The button's word, or null where main offers none: Tars brings them back, or a restart would lose something. */
export const toolsButton = (tools: ShownTools): 'Retry' | 'Restart' | null =>
  !tools.button ? null : tools.restart ? 'Restart' : 'Retry';

let shown: ReadonlyMap<string, ShownTools> = new Map();
const listeners = new Set<() => void>();
/** Agents an event has already spoken for, so the first read cannot undo it. */
const fromEvent = new Set<string>();
let started = false;

const api = () => (typeof window === 'undefined' ? undefined : window.electronAPI?.agent);

/** null: its tools are back, or the agent is gone. */
function put(agentId: string, tools: ShownTools | null): void {
  const next = new Map(shown);
  if (tools) next.set(agentId, tools);
  else next.delete(agentId);
  shown = next;
  for (const listener of listeners) listener();
}

const fresh = (state: AgentTools['state'], button: boolean): ShownTools => ({ state, button, restart: false, busy: false });

function start(): void {
  if (started) return;
  started = true;
  const agent = api();
  agent?.onTools?.(({ agentId, state, button }) => {
    fromEvent.add(agentId);
    put(agentId, state && fresh(state, button));
  });
  agent?.toolsStates?.()
    .then(result => {
      for (const { agentId, state, button } of result?.agents ?? []) if (!fromEvent.has(agentId)) put(agentId, fresh(state, button));
    })
    .catch(() => {});
}

export function subscribeTools(listener: () => void): () => void {
  start();
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export const toolsOf = (agentId: string): ShownTools | undefined => shown.get(agentId);

/** The button: Tars tries again, or, for a CLI only a restart helps, restarts it on its own conversation. */
export async function pressTools(agentId: string): Promise<void> {
  const agent = api();
  const before = shown.get(agentId);
  if (!agent || !before || before.busy) return;
  const pressed: ShownTools = { ...before, busy: true, failed: undefined };
  put(agentId, pressed);
  // An event that came meanwhile is newer than this answer, and keeps its place.
  const answer = (tools: ShownTools | null) => { if (shown.get(agentId) === pressed) put(agentId, tools); };
  try {
    if (before.restart) {
      const result = await agent.toolsRestart?.(agentId);
      // Restarted: the event of its new session ends the line, and the button stays off until then.
      if (result?.success) return;
      if (result?.error) return answer({ ...before, failed: result.error });
    } else {
      const result = await agent.toolsRetry?.(agentId);
      if (result?.success) return answer(before);
      if (result?.restart) return answer({ ...before, restart: true });
    }
    // Owed nothing any more, or not to be restarted now: what Tars says.
    const now = (await agent.toolsStates?.())?.agents.find(a => a.agentId === agentId);
    answer(now ? fresh(now.state, now.button) : null);
  } catch {
    answer(before);
  }
}
