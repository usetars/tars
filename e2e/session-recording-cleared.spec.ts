import { test, expect, _electron as electron, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, listenForErrors, recordValues, removeHome, stepShot } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * Settings, General, Session recording, #976's last two states (frames c5 5.19 and 5.20), in the real app. Written by
 * Tars-Frontend-2 as #976's proof, adopted into e2e/ by QA in #954 (its API port moved to one no other spec takes).
 *
 * How it can fail, written before it ran:
 * 1. A deletion main reports cleared (UploadState.deletionCleared, 2.1.0's Deletion cleared notice) is not said: no
 *    « Not confirmed » in the Delete everything sent row, no 2.1.0 sentence on hovering, no OK; or it is said under
 *    the label (a hint line), not in the row's control column.
 * 2. OK does not ask main (traces:ackDeletionCleared), or the state stays said once main stops reporting it.
 * 3. With no address in main, Share recordings says anything under its label, or « Not available » is not in its
 *    control column; or its switch or Delete can be pressed.
 * 4. Any page error.
 */
const CLEARED = 'Tars forgot this install; the back-office never confirmed the deletion it waited for';

test('session recording says a deletion never confirmed in its row, OK clears it, and no address is not available', async () => {
  test.setTimeout(180_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-session-recording-cleared-'));
  const dataDir = path.join(home, '.tars');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'app-settings.json'), JSON.stringify({
    autoStartAgentsOnLaunch: false,
    traces: { record: true, projects: [], capBytes: 1024 ** 3, retentionDays: 30, pairs: [], uploadUrl: 'http://127.0.0.1:9' },
  }, null, 2));
  const values: Record<string, unknown> = {};
  const errors: string[] = [];
  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31975), DOROTHY_E2E: '1' },
  });
  try {
    // Main registers its handlers after it has read the agents and made the window, which is after launch answers
    // (BAC-1058: read at once, there was none yet): waited for, and still a failure when main never registers it.
    await expect.poll(() => app.evaluate(({ ipcMain }) => (ipcMain as unknown as { _invokeHandlers: Map<string, unknown> })._invokeHandlers.has('traces:ackDeletionCleared')),
      { message: 'main registers traces:ackDeletionCleared', timeout: 30_000 }).toBe(true);
    // Main's own upload state, with the cleared mark main sets when it forgets an install a deletion waited on, until
    // the window acknowledges it; the acknowledgments counted.
    await app.evaluate(({ ipcMain }) => {
      const h = (ipcMain as unknown as { _invokeHandlers: Map<string, (...a: unknown[]) => unknown> })._invokeHandlers;
      const g = globalThis as Record<string, unknown>;
      g.__cleared = true;
      g.__acks = 0;
      const real = h.get('traces:uploadState');
      if (!real) throw new Error('no traces:uploadState handler');
      h.set('traces:uploadState', async (...a: unknown[]) => ({ ...(await real(...a) as object), deletionCleared: g.__cleared === true }));
      h.set('traces:ackDeletionCleared', () => { g.__acks = (g.__acks as number) + 1; g.__cleared = false; return { ok: true }; });
    });
    const page: Page = await app.firstWindow();
    listenForErrors(page, errors);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${DEV_URL}/settings?section=session-recording`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('switch', { name: 'Record sessions', exact: true })).toBeEnabled({ timeout: 60_000 });
    const rowOf = (label: string) => page.locator('[data-settings-row]').filter({ has: page.locator('[data-settings-label]', { hasText: new RegExp(`^${label}$`) }) });
    const deleteRow = rowOf('Delete everything sent');
    const shareRow = rowOf('Share recordings');

    // 1. Said in the row, at the right, the sentence on hovering, nothing under the label.
    const notice = deleteRow.locator('[data-deletion-cleared]');
    await expect(notice).toHaveText(/^Not confirmed\s*OK$/, { timeout: 15_000 });
    values.noticeTitle = await notice.getAttribute('title');
    expect(values.noticeTitle).toBe(CLEARED);
    await expect(deleteRow.locator('[data-settings-hint]'), 'nothing under the label').toHaveCount(0);
    await expect(deleteRow.getByRole('button', { name: 'Delete', exact: true })).toBeEnabled();
    await stepShot(page, '01-deletion-not-confirmed');

    // 2. OK asks main once, and the state goes.
    await notice.getByRole('button', { name: 'OK', exact: true }).click();
    await expect(notice).toHaveCount(0, { timeout: 15_000 });
    values.acks = await app.evaluate(() => (globalThis as Record<string, unknown>).__acks);
    expect(values.acks).toBe(1);
    await stepShot(page, '02-acknowledged');

    // 3. No address in main: Not available in the row, the switch and Delete greyed, nothing under the label.
    const call = <T>(name: string, arg?: unknown) => page.evaluate(([n, x]) => (window as unknown as { electronAPI: { traces: Record<string, (v?: unknown) => Promise<unknown>> } }).electronAPI.traces[n as string](x), [name, arg] as const) as Promise<T>;
    values.emptied = await call('setSettings', { uploadUrl: '' });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('switch', { name: 'Record sessions', exact: true })).toBeEnabled({ timeout: 60_000 });
    await expect(shareRow.locator('[data-share-value]')).toHaveText('Not available', { timeout: 15_000 });
    await expect(shareRow.locator('[data-settings-hint]'), 'nothing under the label').toHaveCount(0);
    await expect(shareRow.getByRole('switch', { name: 'Share recordings', exact: true })).toBeDisabled();
    await expect(deleteRow.getByRole('button', { name: 'Delete', exact: true })).toBeDisabled();
    values.shareRow = await shareRow.innerText();
    await stepShot(page, '03-not-available');
    await page.evaluate(() => localStorage.setItem('tars-theme', 'light'));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(shareRow.locator('[data-share-value]')).toHaveText('Not available', { timeout: 60_000 });
    await stepShot(page, '04-not-available-light');

    recordValues({ ...values, pageErrors: errors });
    expect(errors, errors.join('\n')).toEqual([]);
  } finally {
    await app.close().catch(() => { /* gone */ });
    await removeHome(home);
  }
});
