/**
 * `read`, one at a time: asked while one is out, it is done once more when that one ends, however many asked meanwhile.
 * So the last answer in is the newest, and a caller's promise ends with a reading begun after it asked.
 */
export function oneReadAtATime(read: () => Promise<void>): () => Promise<void> {
  let out: Promise<void> | null = null;
  let next: Promise<void> | null = null;
  const start = (): Promise<void> => {
    const mine: Promise<void> = read().finally(() => { if (out === mine) out = null; });
    out = mine;
    return mine;
  };
  const again = () => { next = null; return start(); };
  return () => {
    if (next) return next;
    if (!out) return start();
    next = out.then(again, again);
    return next;
  };
}
