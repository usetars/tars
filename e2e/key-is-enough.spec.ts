import { test, expect, _electron as electron, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { LATEST_RELEASE, WHATS_NEW_STORAGE_KEY } from '@/data/changelog';
import { launchSandboxed, listenForErrors, markWhatsNewSeen, recordValues, stepShot, removeHome } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';
import { openSettingsBlock } from './settings-pages.mjs';

/**
 * A key is enough (2.1.3): a person pastes MiMo's key in Settings and nothing else, and New agent offers MiMo.
 *
 * The real app on a sandbox HOME with no key, and an invented one: no agent is started, so nothing is sent to Xiaomi.
 * How it fails, written before the code (2026-12-26):
 * 1. the key pasted leaves "Use MiMo (Xiaomi)" off, on the page or in app-settings.json, or New agent says no api key;
 * 2. the first click on the switch does not turn it off, the page having kept the old one;
 * 3. a switch turned off comes back on when Tars is started again, or New agent goes on offering MiMo;
 * 4. the key cleared leaves the switch on;
 * 5. the key is held by the page, or lands in app-settings.json.
 * 6. an agent that ran through OpenRouter before 2.1.3 is not named at the first start, so it changes service by itself;
 *    or the record is made again at the next one, and holds back an agent created since;
 * 7. a settings file Tars cannot read is written over at the start.
 * 8. a start that cannot read the keys writes over them, or makes the record without them; or a start that can writes
 *    the keys' file.
 * 9. MiMo's key pasted over a damaged settings file is saved, and MiMo's agent is named on OpenRouter all the same; or
 *    nobody is named until the next start, or NVIDIA's agent, whose key was not pasted, is not.
 * The artefact: values.json, the screenshots, and with E2E_TRACE=on the app's trace.
 * Run it: npx tsc -p electron/tsconfig.json, then npx playwright test e2e/key-is-enough.spec.ts
 */

const KEY = 'sk-e2e-invented-mimo-key';
const PORT = 31720;
const SPLASH = 'div.fixed.inset-0.z-\\[200\\]';

test("a pasted key turns its service on, and the person's own choice outlives a restart", async () => {
  test.setTimeout(300_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-key-is-enough-'));
  const dir = path.join(home, '.tars');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agents.json'), '[]');
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9' }));
  const plain = () => fs.readFileSync(path.join(dir, 'app-settings.json'), 'utf8');
  const enabled = () => (JSON.parse(plain()) as { mimoEnabled?: boolean }).mimoEnabled;
  const secret = () => (JSON.parse(fs.readFileSync(path.join(home, '.tars-private', 'settings-secrets.json'), 'utf8')) as { mimoApiKey?: string }).mimoApiKey;

  const errors: string[] = [];
  const values: Record<string, unknown> = {};
  const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };

  const launch = async () => {
    const app = await launchSandboxed(electron, home, {
      env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(PORT), DOROTHY_E2E: '1' },
    });
    const page = await app.firstWindow();
    listenForErrors(page, errors);
    await markWhatsNewSeen(page, WHATS_NEW_STORAGE_KEY, String(LATEST_RELEASE.id));
    await page.setViewportSize({ width: 1440, height: 900 });
    return { app, page };
  };
  /** MiMo's own page in Settings, AI providers. */
  const openMimo = async (page: Page) => {
    await page.goto(`${DEV_URL}/settings`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator(SPLASH)).toHaveCount(0, { timeout: 30_000 });
    await openSettingsBlock(page, 'ai-providers');
    const list = page.locator('[data-provider-page="list"]');
    const row = list.locator('[data-provider-row="mimo"]');
    const folded = list.locator('[data-provider-row="no-key"]');
    await expect(folded).toBeVisible({ timeout: 30_000 });
    if (await row.count() === 0) await folded.click();
    await row.click();
    const own = page.locator('[data-provider-page="mimo"]');
    await expect(own).toBeVisible();
    return { own, use: own.getByRole('switch', { name: 'Use MiMo (Xiaomi)', exact: true }) };
  };
  /** What New agent says of MiMo in its list of providers. */
  const offered = async (page: Page) => {
    await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator(SPLASH)).toHaveCount(0, { timeout: 30_000 });
    await page.getByRole('button', { name: '+ Agent', exact: true }).click();
    const modal = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: 'New agent', exact: true }) });
    await expect(modal).toBeVisible();
    await modal.getByRole('button', { name: 'What it runs', exact: true }).click();
    return page.locator('[role="option"][data-value="mimo"]');
  };

  let { app, page } = await launch();
  try {
    // 1. The key pasted, and nothing else.
    let mimo = await openMimo(page);
    await expect(mimo.use).toHaveAttribute('aria-checked', 'false');
    await mimo.own.getByLabel('API key', { exact: true }).fill(KEY);
    await mimo.own.getByRole('button', { name: 'set', exact: true }).click();
    await expect(mimo.own).toContainText('a key is set', { timeout: 15_000 });
    await expect(mimo.use).toHaveAttribute('aria-checked', 'true');
    await expect.poll(enabled, { timeout: 15_000 }).toBe(true);
    expect(secret()).toBe(KEY);
    // 5.
    expect(plain()).not.toContain(KEY);
    expect(await page.content()).not.toContain(KEY);
    await stepShot(page, '01-key-pasted');

    let option = await offered(page);
    await expect(option).toContainText('ready', { timeout: 30_000 });
    await expect(option).toBeEnabled();
    keep({ pasted: { enabled: enabled(), offered: await option.innerText() } });
    await stepShot(page, '02-new-agent-offers-mimo');

    // 2. Turned off by hand, on the first click after the key was set and the page drawn again.
    mimo = await openMimo(page);
    await expect(mimo.use).toHaveAttribute('aria-checked', 'true');
    await mimo.use.click();
    await expect(mimo.use).toHaveAttribute('aria-checked', 'false');
    await expect.poll(enabled, { timeout: 15_000 }).toBe(false);

    // 3. Tars started again: still off, the key still there.
    await app.close();
    ({ app, page } = await launch());
    mimo = await openMimo(page);
    await expect(mimo.own).toContainText('a key is set', { timeout: 30_000 });
    await expect(mimo.use).toHaveAttribute('aria-checked', 'false');
    expect(enabled()).toBe(false);
    await stepShot(page, '03-still-off-after-a-restart');
    option = await offered(page);
    await expect(option).toContainText('no api key', { timeout: 30_000 });
    keep({ restarted: { enabled: enabled(), offered: await option.innerText() } });

    // 2 and 4, on one page never drawn again: replaced it goes on, the next click turns it off; replaced and cleared, off.
    mimo = await openMimo(page);
    const replace = async (key: string) => {
      await mimo.own.getByRole('button', { name: 'replace', exact: true }).click();
      await mimo.own.getByLabel('API key', { exact: true }).fill(key);
      await mimo.own.getByRole('button', { name: 'set', exact: true }).click();
      await expect(mimo.use).toHaveAttribute('aria-checked', 'true', { timeout: 15_000 });
      await expect.poll(enabled, { timeout: 15_000 }).toBe(true);
    };
    await replace(`${KEY}-2`);
    await mimo.use.click();
    await expect.poll(enabled, { timeout: 15_000 }).toBe(false);
    await replace(`${KEY}-3`);
    await mimo.own.getByRole('button', { name: 'clear', exact: true }).click();
    await page.getByRole('alertdialog', { name: 'Clear API key' }).getByRole('button', { name: 'clear', exact: true }).click();
    await expect(mimo.use).toHaveAttribute('aria-checked', 'false', { timeout: 15_000 });
    await expect.poll(enabled, { timeout: 15_000 }).toBe(false);
    await expect.poll(() => secret() ?? '', { timeout: 15_000 }).toBe('');
    await stepShot(page, '04-key-cleared');
    keep({ cleared: { enabled: enabled() }, pageErrors: errors });
    expect(errors, errors.join('\n')).toEqual([]);
  } finally {
    await app.close().catch(() => { /* gone */ });
    await removeHome(home);
  }
});

test('the agents that ran through OpenRouter are named once, and a damaged settings file is left as it is', async () => {
  test.setTimeout(300_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-kept-route-'));
  const dir = path.join(home, '.tars');
  const file = path.join(dir, 'app-settings.json');
  const project = path.join(home, 'demo');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(project);
  fs.mkdirSync(path.join(home, '.tars-private'), { mode: 0o700 });
  fs.writeFileSync(path.join(home, '.tars-private', 'settings-secrets.json'), JSON.stringify({ mimoApiKey: KEY, openRouterApiKey: 'sk-e2e-invented-router-key' }), { mode: 0o600 });
  const agent = (id: string, provider: string) => ({
    id, name: id, provider, character: 'robot', status: 'idle', skills: [], projectPath: project, role: 'worker',
    createdAt: '2026-12-01T08:00:00.000Z', lastActivity: '2026-12-01T08:00:00.000Z',
  });
  const seed = (...agents: object[]) => fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify(agents));
  const kept = () => (JSON.parse(fs.readFileSync(file, 'utf8')) as { keptOnOpenRouter?: unknown }).keptOnOpenRouter;
  const once = async (check: (page: Page) => Promise<void>) => {
    const app = await launchSandboxed(electron, home, {
      env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(PORT), DOROTHY_E2E: '1' },
    });
    try {
      const page = await app.firstWindow();
      await expect(page.locator(SPLASH)).toHaveCount(0, { timeout: 60_000 });
      await check(page);
    } finally {
      await app.close().catch(() => { /* gone */ });
    }
  };
  try {
    fs.writeFileSync(file, JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9' }));
    seed(agent('before', 'mimo'), agent('other', 'claude'));
    // 8. The keys cannot be read at this start: a folder stands where their file was, put back once Tars is closed.
    const keysFile = path.join(home, '.tars-private', 'settings-secrets.json');
    const keysBefore = fs.readFileSync(keysFile, 'utf8');
    fs.renameSync(keysFile, `${keysFile}.held`);
    fs.mkdirSync(keysFile);
    await once(async () => { expect(kept()).toBeUndefined(); });
    expect(fs.statSync(keysFile).isDirectory()).toBe(true);
    fs.rmdirSync(keysFile);
    fs.renameSync(`${keysFile}.held`, keysFile);
    await once(async () => { await expect.poll(kept, { timeout: 15_000 }).toEqual({ before: 'mimo' }); });
    seed(agent('before', 'mimo'), agent('since', 'mimo'));
    await once(async () => { expect(kept()).toEqual({ before: 'mimo' }); });
    expect(fs.readFileSync(keysFile, 'utf8')).toBe(keysBefore);
    recordValues({ kept: kept() });

    const damaged = '{"autoStartAgentsOnLaunch": false, "ollamaBaseUrl": ';
    fs.writeFileSync(file, damaged);
    // 9. MiMo's key pasted over it is the person's decision: MiMo's agent is not named, NVIDIA's is, in the same run.
    fs.writeFileSync(keysFile, JSON.stringify({ ...JSON.parse(keysBefore), nvidiaApiKey: 'sk-e2e-invented-nvidia-key' }), { mode: 0o600 });
    seed(agent('before', 'mimo'), agent('third', 'nvidia'));
    await once(async (page) => {
      expect(fs.readFileSync(file, 'utf8')).toBe(damaged);
      const pasted = await page.evaluate((key) => window.electronAPI!.secrets!.set('mimoApiKey', key), KEY);
      expect(pasted).toMatchObject({ success: true });
      await expect.poll(kept, { timeout: 15_000 }).toEqual({ third: 'nvidia' });
    });
    recordValues({ keptOnceMimoKeyPasted: kept() });
  } finally {
    await removeHome(home);
  }
});
