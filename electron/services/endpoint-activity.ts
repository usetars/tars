/**
 * Each agent's requests in flight at Tars's endpoint proxy, counted as they
 * start and end (services/traces-runtime.ts, wired to the proxy). Kept in a
 * module of its own so the stall watch can read it without pulling in the
 * traces runtime (BAC-964).
 */
const inFlight = new Map<string, number>();

/** A request of the agent's in flight (+1) or over (-1). */
export function noteRequestInFlight(agentId: string, delta: number): void {
  const n = Math.max(0, (inFlight.get(agentId) ?? 0) + delta);
  if (n) inFlight.set(agentId, n);
  else inFlight.delete(agentId);
}

export function requestInFlightCount(agentId: string): number {
  return inFlight.get(agentId) ?? 0;
}

/** Test seam and runtime reset. */
export function clearRequestInFlight(): void {
  inFlight.clear();
}
