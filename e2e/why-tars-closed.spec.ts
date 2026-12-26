import { test, expect, _electron as electron } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, recordValues } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * Tars writes why it closed in its run's record, for the version an update installs (BAC-1135), in the real app: an
 * update's quit, by the event `before-quit-for-update` that electron-updater (Windows, Linux) and Electron (macOS) send
 * as it quits the app, and a person's own, which says nothing. The next launch of this version is a normal one.
 */
test('the run record says when an update quit Tars, and nothing of a quit the person made', async () => {
  test.setTimeout(180_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-why-'));
  fs.mkdirSync(path.join(home, '.tars'), { recursive: true });
  const record = () => JSON.parse(fs.readFileSync(path.join(home, '.tars-private', 'run-state.json'), 'utf8')) as Record<string, unknown>;
  const run = async (update: boolean) => {
    const app = await launchSandboxed(electron, home, {
      env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31781), DOROTHY_E2E: '1' },
    });
    const page = await app.firstWindow();
    await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window as unknown as { electronAPI?: unknown }).electronAPI);
    await expect.poll(() => fs.existsSync(path.join(home, '.tars-private', 'run-state.json')) && record().cleanExit).toBe(false);
    if (update) await app.evaluate(({ autoUpdater }) => { autoUpdater.emit('before-quit-for-update'); });
    await app.close();
    return record();
  };
  const [byUpdate, byHand] = [await run(true), await run(false)];
  recordValues({ byUpdate, byHand });
  expect(byUpdate).toMatchObject({ cleanExit: true, endedFor: 'update', working: [] });
  expect(byHand).toMatchObject({ cleanExit: true });
  expect(byHand).not.toHaveProperty('endedFor');
});
