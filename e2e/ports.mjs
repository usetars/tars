/**
 * The ports an E2E run takes, and where its artefacts go.
 *
 * Every port moves together by E2E_PORT_OFFSET: `next dev` listens on
 * 3100 + offset and each suite's app on its own API port + offset. Two runs
 * on the same machine, each with its own offset, never meet; with the
 * variable unset, nothing moves from the ports the suites always had. An
 * offset that is not a whole number is refused rather than read as 0, which
 * would put the run on another run's ports.
 *
 * Runs side by side on Linux go down, not up: 0, -900, then -1800. The suites
 * take 31301 to 32166 and Linux hands out 32768 and up by itself, so no second
 * run fits above the first. -2000 is the lowest, which keeps `next dev` over
 * 1024. Under -1301 the suites meet the ports the unit tests hold (24000 to
 * 29999, __tests__/setup/held-port.ts): no vitest beside such a run.
 *
 * Read by playwright.config.ts, the global setup and every spec, so the
 * server the config starts and the URL the specs open are the same one.
 */

function readOffset() {
  const raw = process.env.E2E_PORT_OFFSET;
  if (raw === undefined || raw === '') return 0;
  if (!/^-?\d+$/.test(raw) || Number(raw) < -2_000 || Number(raw) > 20_000) {
    throw new Error(`E2E_PORT_OFFSET must be a whole number from -2000 to 20000, not ${JSON.stringify(raw)}`);
  }
  return Number(raw);
}

export const PORT_OFFSET = readOffset();

/** Where `next dev` listens for this run. */
export const DEV_PORT = 3100 + PORT_OFFSET;

/** The renderer every spec opens: DOROTHY_DEV_URL when the caller set one, else this run's `next dev`. */
export const DEV_URL = process.env.DOROTHY_DEV_URL || `http://localhost:${DEV_PORT}`;

/** What an installed Tars listens on: its API, the OpenAI bridge and the endpoint proxy (electron/constants/index.ts). */
const INSTALLED_TARS = [31415, 31416, 31417];

/**
 * A suite's API port for this run: its own base, moved by the offset. The app
 * under test takes the two ports after it as well. A base that meets the
 * installed Tars's ports is refused: with a Tars open on the machine, that
 * suite could never start, and only said that its page did not come
 * (note-message and waits-digest, 21/12).
 */
export function apiPort(base) {
  const meets = INSTALLED_TARS.find(port => port >= base && port <= base + 2);
  if (meets) throw new Error(`apiPort(${base}) takes ${base} to ${base + 2}, and ${meets} is the installed Tars's: give this suite another base`);
  return String(base + PORT_OFFSET);
}
