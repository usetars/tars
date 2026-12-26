import * as net from 'node:net';

/**
 * A free loopback port for a test that holds it, gives it back, and expects to find it free a moment later.
 *
 * A port asked of the system (`listen(0)`) is one it hands to anybody: between the moment the test gives it back and
 * the retry it waits for, another test file's server gets the same one and keeps it (v3-e1a-0, 22/12: 44039, refused
 * five times in a row). The system hands out 32768 and up on Linux, 49152 and up on macOS and Windows, so these are
 * taken below that, where a port is only ever asked for by its number. 24000 to 29999: above the last `next dev` an
 * E2E run can ask for (23100, e2e/ports.mjs), under the first port of a suite and of an installed Tars, but for a run
 * whose E2E_PORT_OFFSET is under -1301, which no vitest runs beside. A hundred for
 * each worker of the run, so that two files running side by side never look at the same ones.
 */
const FIRST = 24_000;
const FOR_EACH_WORKER = 100;
const WORKERS = 60;

export async function heldPort(worker = Number(process.env.VITEST_POOL_ID) || 0): Promise<number> {
  const first = FIRST + (worker % WORKERS) * FOR_EACH_WORKER;
  // From anywhere in the worker's hundred: a second run on the same machine has the same workers.
  const start = Math.floor(Math.random() * FOR_EACH_WORKER);
  for (let i = 0; i < FOR_EACH_WORKER; i += 1) {
    const port = first + ((start + i) % FOR_EACH_WORKER);
    if (await isFree(port)) return port;
  }
  throw new Error(`no free port from ${first} to ${first + FOR_EACH_WORKER - 1}`);
}

function isFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => { probe.close(() => resolve(true)); });
  });
}
