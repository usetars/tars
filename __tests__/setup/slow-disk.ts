/**
 * A disk that gives 64 MB a second, so what a reading costs does not depend on the machine a test runs on (BAC-1241).
 * A test file mocks `fs` with it, and turns it on around what it measures:
 *
 *   vi.mock('fs', async (importOriginal) => (await import('../../setup/slow-disk')).slowDisk(await importOriginal()));
 */
export const disk = { slow: false };

const BYTES_PER_MS = 64 * 1024;
const busy = (bytes: number) => {
  const end = performance.now() + bytes / BYTES_PER_MS;
  while (performance.now() < end) { /* the disk */ }
};

export function slowDisk(actual: typeof import('fs')) {
  const readFileSync = (...args: unknown[]) => {
    const data = (actual.readFileSync as (...a: unknown[]) => string | Buffer)(...args);
    if (disk.slow) busy(data.length);
    return data;
  };
  const readSync = (...args: unknown[]) => {
    const read = (actual.readSync as (...a: unknown[]) => number)(...args);
    if (disk.slow) busy(read);
    return read;
  };
  return { ...actual, readFileSync, readSync, default: { ...actual, readFileSync, readSync } };
}
