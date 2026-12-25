import { performance } from 'perf_hooks';

/**
 * How a long piece of work shares the main process, which paints the window, pumps every terminal and answers the
 * agents: it hands the event loop back whenever it has kept it for longer than a frame (BAC-1241).
 *
 * Await it between two items, never inside the arithmetic of one: what the work reads must not change under it while
 * it waits, so it works on what it copied at its start. By time rather than by count, because the items are uneven:
 * of 1826 transcripts, 16 are over 10 MB and the largest is 65 MB, and a slice of twenty-five files was 604 ms
 * whenever a big one fell inside it.
 *
 * On a clock that only goes forward: the machine's time set back must not stop the breaths.
 */
const BREATH_MS = 8;
let lastBreath = -Infinity;

export async function breatheIfDue(): Promise<void> {
  const now = performance.now();
  if (now - lastBreath < BREATH_MS) return;
  lastBreath = now;
  await new Promise<void>(resolve => setImmediate(resolve));
}

/** Work written as steps, done while the rest of Tars runs: what it reads may change between two of them. */
export async function inSlices<T>(work: Generator<void, T>): Promise<T> {
  let step = work.next();
  while (!step.done) {
    await breatheIfDue();
    step = work.next();
  }
  return step.value;
}

/** The same work in one go, for a decision that must hold when it is acted on. */
export function atOnce<T>(work: Generator<void, T>): T {
  let step = work.next();
  while (!step.done) step = work.next();
  return step.value;
}
