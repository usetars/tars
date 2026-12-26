/**
 * One `gh` at a time for the reads Tars makes by itself, on its own clock (services/github-watch.ts, and
 * services/ci-watch.ts through it). On macOS each `gh` reads its token from the keychain, and the timers of several
 * watches can fall together.
 *
 * Not the ones somebody waits for (a verdict's checks within its deadline, a worktree's merged pull request, the
 * window's own): behind a slow read they would answer late.
 */
let last: Promise<unknown> = Promise.resolve();

export function oneGhAtATime<T>(read: () => Promise<T>): Promise<T> {
  const mine = last.then(read, read);
  last = mine.catch(() => undefined);
  return mine;
}
