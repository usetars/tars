import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';
import { launchSandboxed, listenForErrors, recordValues, removeHome, stepShot } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * Keep every recorded session (BAC-1231), in the real app, over four starts on one sandbox home whose settings hold a
 * size of 1,000 bytes, which any session passes, and 9 days: sessions that ended 40, 20 and 1 days ago, recorded by the
 * app's own store. No screen sets the choice yet: the window's own call does (`traces.setSettings`).
 *
 * How it fails, written before the code:
 * 1. The choice is made, and a sweep, or the one of the next start, deletes a session past its 9 days.
 * 2. The settings file holds two numbers the previous Tars (2.1.2) would delete by.
 * 3. The choice taken back deletes at once, or the settings file changes, before it is confirmed; or the count is not
 *    the two sessions past their days.
 * 4. A start whose settings file is broken deletes by the default limits, or does not hold the choice.
 * 5. Confirmed, the two are not deleted, or the owner's two numbers do not come back.
 * 6. An uncaught error in the page.
 * 7. The size deletes: the session within its 9 days goes, or is in the count, since the store is past 1,000 bytes.
 * The artefact: values.json (the sessions and the settings at each step), the Traces page at each start, the app's logs.
 * To run it again: npx playwright test e2e/traces-keep-every.spec.ts
 */

const DAY = 86_400_000;
const GIB = 1024 ** 3;
const BYTES = 1000;
type Api = { electronAPI: Record<string, Record<string, (...a: unknown[]) => Promise<unknown>>> };
type Settings = { keepAll?: boolean; capBytes: number; retentionDays: number; limitsBefore?: { capBytes: number; retentionDays: number } };
type Answer = { ok: boolean; error?: string; settings?: Settings; wouldDelete?: { sessions: number; from: number; to: number } };

test('every recorded session is kept until the owner confirms, with the count, that some may go', async () => {
  test.setTimeout(5 * 60_000);
  const home = fs.mkdtempSync('/tmp/dorothy-e2e-traces-keep-every-');
  const project = path.join(home, 'projects', 'project-a');
  const dir = path.join(home, '.tars');
  const settingsFile = path.join(dir, 'app-settings.json');
  for (const d of [project, dir]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'agents.json'), '[]');
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(settingsFile, JSON.stringify({
    autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', traces: { record: true, capBytes: BYTES, retentionDays: 9 },
  }, null, 2));

  const port = apiPort(31997);
  const runtime = `${path.resolve('electron', 'dist')}/services/traces-runtime.js`;
  const values: Record<string, unknown> = {};
  const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };
  const errors: string[] = [];
  let app: ElectronApplication | undefined;
  let page: Page;
  const start = async (n: number) => {
    app = await launchSandboxed(electron, home, { env: { NODE_ENV: 'development', DOROTHY_DEV_URL: `${DEV_URL}/traces`, DOROTHY_API_PORT: port, DOROTHY_E2E: '1' } });
    const log = test.info().outputPath(`app-${n}.log`);
    app.process().stdout?.on('data', (d) => fs.appendFileSync(log, d));
    app.process().stderr?.on('data', (d) => fs.appendFileSync(log, d));
    page = await app.firstWindow();
    listenForErrors(page, errors);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForLoadState('domcontentloaded');
  };
  const stop = async () => { await app?.close(); app = undefined; };
  const api = <T>(name: string, ...args: unknown[]) =>
    page.evaluate(({ name, args }) => (window as unknown as Api).electronAPI.traces[name](...args), { name, args }) as Promise<T>;
  // A sweep asked now, and waited for: the start's own is done or joined by then.
  const sweep = () => app!.evaluate(async (_e, r) => { await process.mainModule!.require(r).sweepTraces(); }, runtime);
  const sessions = async () => (await api<{ sessions: Array<{ traceId: string }> }>('list', {})).sessions.map(s => s.traceId).sort();
  // The page opens on the last 7 days; the two older sessions are under `all`.
  const showAll = async () => {
    await expect(page.locator('[data-trace-session]').first(), 'the page has read the sessions').toBeVisible({ timeout: 60_000 });
    await page.getByRole('radiogroup', { name: 'Started' }).getByRole('radio', { name: 'all', exact: true }).click();
  };
  const onDisk = () => (JSON.parse(fs.readFileSync(settingsFile, 'utf8')) as { traces: Settings }).traces;
  const ALL = ['ended-1-day', 'ended-20-days', 'ended-40-days'];

  try {
    // 1. The sessions, then the choice.
    await start(1);
    await app!.evaluate(async (_e, o) => {
      const store = process.mainModule!.require(o.runtime).traceStore();
      const body = (v: unknown) => Buffer.from(JSON.stringify(v));
      for (const [traceId, days] of o.seed) {
        const at = Date.now() - days * o.day;
        await store.openTrace({ traceId, projectPath: o.project, agentId: 'a1', agentName: traceId, harness: 'qwen-code', endpointId: 'ep-000001', endpointName: 'E', model: 'open-coder-1', startedAt: at - 60_000 });
        await store.ingest({ traceId, agentId: 'a1', surface: 'openai_chat', startedAt: at - 60_000, endedAt: at - 59_000, status: 200, contentType: 'application/json',
          requestBody: body({ model: 'open-coder-1', messages: [{ role: 'user', content: `the task of ${traceId}` }] }),
          responseBody: body({ choices: [{ message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 1 } }), attempts: 1, heldMs: 0 });
        await store.endTrace(traceId, at);
      }
    }, { runtime, project, day: DAY, seed: [['ended-40-days', 40], ['ended-20-days', 20], ['ended-1-day', 1]] as Array<[string, number]> });
    expect(await sessions(), 'recorded').toEqual(ALL);
    expect((await api<{ bytes: number }>('stats')).bytes, 'past the size of the settings').toBeGreaterThan(BYTES);
    const chosen = await api<Answer>('setSettings', { keepAll: true });
    await sweep();
    keep({ chosen, afterChoice: await sessions(), diskAfterChoice: onDisk() });
    expect(chosen).toMatchObject({ ok: true, settings: { keepAll: true, limitsBefore: { capBytes: BYTES, retentionDays: 9 } } });
    expect(await sessions(), 'after a sweep').toEqual(ALL);
    // What 2.1.2 reads: two numbers, by which nothing recorded can go.
    expect(onDisk().retentionDays, 'the days 2.1.2 reads').toBeGreaterThan(3650);
    expect(onDisk().capBytes, 'the cap 2.1.2 reads').toBeGreaterThan(1024 * GIB);
    await stop();

    // 2. The next start's sweep, then the choice taken back: the count, and nothing else.
    await start(2);
    await sweep();
    expect(await sessions(), 'after the next start').toEqual(ALL);
    await showAll();
    await expect(page!.locator('[data-trace-session]')).toHaveCount(3, { timeout: 60_000 });
    await stepShot(page!, '01-all-kept');
    const saved = fs.readFileSync(settingsFile, 'utf8');
    const asked = await api<Answer>('setSettings', { keepAll: false });
    await sweep();
    keep({ asked, afterAsked: await sessions() });
    expect(asked, JSON.stringify(asked)).toMatchObject({ ok: false, wouldDelete: { sessions: 2 } });
    expect(await sessions(), 'asked, not confirmed').toEqual(ALL);
    expect(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).traces, 'the settings file').toEqual(JSON.parse(saved).traces);
    await stop();

    // 3. A start whose settings file is broken.
    fs.writeFileSync(settingsFile, saved.slice(0, Math.floor(saved.length / 2)));
    await start(3);
    await sweep();
    const broken = { sessions: await sessions(), settings: await api<Settings>('settings') };
    keep({ broken });
    expect(broken.sessions, 'a broken settings file').toEqual(ALL);
    expect(broken.settings.keepAll, 'the choice held for it').toBe(true);
    await stop();

    // 4. The file whole again, and the choice taken back, confirmed.
    fs.writeFileSync(settingsFile, saved);
    await start(4);
    const done = await api<Answer>('setSettings', { keepAll: false, confirmDeletes: 2 });
    await sweep();
    keep({ done, afterConfirmed: await sessions(), diskAfterConfirmed: onDisk(), pageErrors: errors });
    expect(done).toMatchObject({ ok: true, settings: { keepAll: false, capBytes: BYTES, retentionDays: 9 } });
    expect(await sessions(), 'confirmed').toEqual(['ended-1-day']);
    await showAll();
    await expect(page!.locator('[data-trace-session]')).toHaveCount(1, { timeout: 60_000 });
    await stepShot(page!, '02-confirmed');
    expect(errors, errors.join('\n')).toEqual([]);
  } finally {
    await app?.close().catch(() => { /* gone */ });
    await removeHome(home);
  }
});
