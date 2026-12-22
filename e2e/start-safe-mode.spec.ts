import { test, expect, _electron as electron } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, recordValues } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * BAC-1057, in the real app: a launch that dies in a heavy startup step is
 * recorded with that step, the next launch skips it, and after three short
 * crashes in a row Tars starts in safe mode, skips every heavy startup step,
 * says which ones it skipped in run-state.json, and stays open. A launch that
 * stays open for the hold leaves safe mode by itself.
 *
 * The three crashes happen in three different startup steps: run-token-sweep,
 * traces-sweep and claude-stats. The final launch has no kill step, so it
 * reaches safe mode and opens its window.
 */

type RunState = {
  cleanExit?: boolean;
  safeMode?: boolean;
  shortCrashes?: number;
  step?: string;
  skippedSteps?: string[];
};

const readRunState = (home: string): RunState => {
  try {
    return JSON.parse(fs.readFileSync(path.join(home, '.tars-private', 'run-state.json'), 'utf8')) as RunState;
  } catch {
    return {};
  }
};

const envFor = (home: string, extra: Record<string, string> = {}) => ({
  NODE_ENV: 'development',
  DOROTHY_DEV_URL: DEV_URL,
  DOROTHY_API_PORT: apiPort(31500),
  DOROTHY_E2E: '1',
  ...extra,
});

async function launchUntilKilled(home: string, step: string): Promise<void> {
  let app: Awaited<ReturnType<typeof launchSandboxed>> | null = null;
  try {
    app = await launchSandboxed(electron, home, {
      env: envFor(home, { DOROTHY_E2E_KILL_STEP: step }),
    });
  } catch {
    // The process may die before Playwright finishes attaching to it.
  }
  if (app) {
    const proc = app.process();
    if (proc.exitCode === null && proc.signalCode === null) {
      await Promise.race([
        new Promise<void>((resolve) => proc.once('exit', () => resolve())),
        new Promise<void>((resolve) => { setTimeout(resolve, 20_000).unref?.(); }),
      ]);
    }
    try { await app.close(); } catch { /* already gone */ }
  }
  await expect.poll(() => readRunState(home).step, { timeout: 30_000 }).toBe(step);
}

test('three short startup crashes put Tars in safe mode, it skips the heavy steps and stays open', async () => {
  test.setTimeout(240_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-safe-start-'));
  const project = path.join(home, 'projects', 'demo');
  const dir = path.join(home, '.tars');
  for (const d of [project, dir]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false }));

  // Three launches in a row, each killed inside a different heavy startup step.
  await launchUntilKilled(home, 'run-token-sweep');
  await launchUntilKilled(home, 'traces-sweep');
  await launchUntilKilled(home, 'claude-stats');
  const beforeSafeMode = readRunState(home);
  expect(beforeSafeMode).toMatchObject({ shortCrashes: 2, safeMode: false, step: 'claude-stats' });

  // The fourth launch has no kill step: it reaches safe mode, skips the heavy
  // startup steps, opens its window and stays open.
  const app = await launchSandboxed(electron, home, {
    env: envFor(home, { DOROTHY_E2E_START_HOLD_MS: '20000' }),
  });
  let during: RunState = {};
  let afterHold: RunState = {};
  try {
    const page = await app.firstWindow();
    await page.goto(`${DEV_URL}/`, { waitUntil: 'domcontentloaded' });
    await expect.poll(() => readRunState(home).safeMode, { timeout: 30_000 }).toBe(true);
    await expect.poll(() => readRunState(home).skippedSteps, { timeout: 30_000 })
      .toEqual(['run-token-sweep', 'traces-sweep', 'kanban-migrate', 'claude-stats']);
    during = readRunState(home);
    expect(during).toMatchObject({ safeMode: true, shortCrashes: 3 });
    expect(during.step).toBeUndefined();
    expect(app.process().exitCode, 'Tars stays open in safe mode').toBeNull();

    // A launch that holds leaves safe mode by itself, without a restart.
    await expect.poll(() => readRunState(home).safeMode, { timeout: 40_000 }).toBe(false);
    afterHold = readRunState(home);
    expect(afterHold).toMatchObject({ safeMode: false, shortCrashes: 0 });
    expect(afterHold.skippedSteps).toEqual(during.skippedSteps);
    expect(app.process().exitCode, 'Tars stays open after leaving safe mode').toBeNull();
    recordValues({ beforeSafeMode, duringSafeMode: during, afterHold, title: await page.title() });
  } finally {
    await app.close();
  }
  const ended = readRunState(home);
  recordValues({ afterQuit: ended });
  expect(ended.cleanExit).toBe(true);
  expect(ended.skippedSteps).toEqual(['run-token-sweep', 'traces-sweep', 'kanban-migrate', 'claude-stats']);
});
