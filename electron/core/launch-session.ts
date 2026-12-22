/**
 * The session Tars started an agent's CLI on, for a CLI whose hooks cannot name the CLI that runs them (2.1.0, grok).
 *
 * grok runs its hooks from its background service, under its own sandbox, where `ps` reads nothing (measured on 2.0.21):
 * a hook cannot say which process it comes from, as agy's name their parent, so a grok run inside an agent's terminal,
 * which inherits the agent's id, its token and Tars's hooks, would pass for the terminal's own. What tells them apart is
 * the session: Tars chooses the id of each grok session it starts (`-s <uuid>`, or the one `--resume` continues), and
 * the hooks route takes a session for that agent under that id alone (hooks-routes.ts).
 *
 * In memory: an agent's terminal does not outlive Tars, and every launch names its session again.
 */
const expected = new Map<string, string>();

/** The session the launch about to start for `agentId` runs on. */
export function expectLaunchSession(agentId: string, sessionId: string): void {
  expected.set(agentId, sessionId);
}

/** The session Tars started `agentId`'s CLI on, when it chose one; undefined for a CLI it lets name its own. */
export function expectedLaunchSession(agentId: string): string | undefined {
  return expected.get(agentId);
}

/** Whether `sessionId` is another session than the one Tars started `agentId` on: refused, when Tars chose one. */
export function isForeignToLaunch(agentId: string, sessionId: string): boolean {
  const own = expected.get(agentId);
  return own !== undefined && own !== sessionId;
}
