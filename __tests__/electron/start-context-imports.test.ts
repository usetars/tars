import { describe, it, expect, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

/**
 * The import graph around a session's starting context (BAC-1071).
 *
 * `traces-runtime.ts` is reached from `claude-provider.ts` through `providers/index.ts`, and calls
 * `setOpenSessionSink` at load, which assigns a `let` in `start-context.ts`. When `start-context.ts`
 * imported `olderThan` from `state-mod.ts`, loading it first walked `state-mod.ts` -> `cli-updater.ts` ->
 * `providers/index.ts` -> `claude-provider.ts` -> `traces-runtime.ts` -> `start-context.ts`, and failed
 * with `Cannot access 'openSession' before initialization`.
 *
 * How it can fail: loading `start-context.ts` first throws, or one provider imported alone after it does.
 */
describe('start-context and the providers load in either order', () => {
  const providers = path.resolve(__dirname, '../../electron/providers');
  const files = fs.readdirSync(providers).filter((f) => f.endsWith('-provider.ts')).sort();

  it('loads start-context first, then every provider alone', async () => {
    expect(files.length).toBeGreaterThan(10);
    for (const file of files) {
      vi.resetModules();
      await expect(import('../../electron/services/start-context'), file).resolves.toBeDefined();
      await expect(import(`../../electron/providers/${file}`), file).resolves.toBeDefined();
    }
  });
});
