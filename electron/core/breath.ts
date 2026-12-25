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
 *
 * One slice for all the work under way, however many pieces ask: thirty agents whose turns begin together would
 * otherwise each take theirs in the same turn of the loop. Once it is used, every piece waits for the next turn, and
 * they go on in the order they asked.
 */
const BREATH_MS = 8;
let sliceStart = -Infinity;
let nextTurn: Promise<void> | undefined;

export async function breatheIfDue(): Promise<void> {
  while (performance.now() - sliceStart >= BREATH_MS) {
    nextTurn ??= new Promise<void>(resolve => setImmediate(() => {
      nextTurn = undefined;
      sliceStart = performance.now();
      resolve();
    }));
    await nextTurn;
  }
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
