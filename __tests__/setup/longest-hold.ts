/**
 * The longest time a piece of work keeps the event loop to itself, in ms: the longest a window's request, a key typed
 * in a terminal or an agent's hook would wait behind it in Tars's main process (BAC-1241).
 *
 * A tick asks for its next turn of the loop each time it runs; the widest gap between two of them is the longest hold.
 */
export async function longestHold(work: () => unknown): Promise<number> {
  let longest = 0;
  let last = performance.now();
  let measuring = true;
  const tick = () => {
    const now = performance.now();
    longest = Math.max(longest, now - last);
    last = now;
    if (measuring) setImmediate(tick);
  };
  setImmediate(tick);
  try {
    await work();
  } finally {
    measuring = false;
  }
  return Math.max(longest, performance.now() - last);
}

/** The rule: nothing keeps the main process to itself longer than this. */
export const HOLD_MAX_MS = 250;

/**
 * The shortest of three measures, each from the state `fresh` makes: another program that takes the processor away
 * lengthens one of them, and work that holds the loop lengthens all three.
 */
export async function steadyHold(fresh: () => void, work: () => unknown): Promise<number> {
  let best = Infinity;
  for (let i = 0; i < 3; i++) {
    fresh();
    best = Math.min(best, await longestHold(work));
    if (best < HOLD_MAX_MS) break;
  }
  return best;
}
