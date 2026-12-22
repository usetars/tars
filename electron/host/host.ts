import type { EngineHost } from './engine-host';

let current: EngineHost | undefined;

/** Called once, before any engine module loads (install.ts for the desktop app). */
export function setHost(host: EngineHost): void {
  current = host;
}

/** The program the engine runs in. Throws before setHost: a path or a secret asked too early must not pass for none. */
export function host(): EngineHost {
  if (!current) throw new Error('No engine host is set yet: setHost() comes before the engine loads');
  return current;
}
