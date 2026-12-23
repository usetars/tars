/**
 * The delays between bind attempts on a loopback port, shared by the local API (services/api-server.ts) and the
 * endpoint proxy (services/endpoint-proxy.ts).
 *
 * The usual cause of EADDRINUSE here is not a permanent squatter: it is the previous Tars still shutting down and
 * holding the port for a second or two, or another program quitting. A single attempt was enough to lose the port
 * for the life of the process, so the schedule front-loads fast retries and then backs off: eight attempts spread
 * over about ninety seconds, then a loud, final give-up.
 *
 * A test build (DOROTHY_E2E=1) may set every delay to DOROTHY_API_RETRY_MS, 200 ms at least, so an E2E of a held
 * port gives up in seconds. It is read only with DOROTHY_E2E=1, whatever the build, and can only make retries
 * shorter.
 */
export const DEFAULT_RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 15000, 30000, 30000];

export function retryDelaysMs(env: NodeJS.ProcessEnv = process.env): number[] {
  const asked = env.DOROTHY_E2E === '1' ? Number(env.DOROTHY_API_RETRY_MS) : NaN;
  if (!Number.isFinite(asked) || asked <= 0) return [...DEFAULT_RETRY_DELAYS_MS];
  return DEFAULT_RETRY_DELAYS_MS.map(() => Math.max(200, Math.round(asked)));
}
