// E2E: the setup assistant (3.0.0, DES-198, BAC-1107; frames 1.19, 1.20, 1.86 and A1 to A7 of design/b/first-launch.pen):
// a new Tars opens on it, over the whole window, one step at a time, up to Open Tars; then it is a list.
//
// How it can fail (written after the screen, never run yet):
// 1. A new Tars does not open on it, at the address the app itself starts on (Home) or on Workspace or Chats, or shows the
//    app's sidebar beside it. Home is written before its code, in the 3.0.0 assembly c: red there until Home asks too.
// 2. The left panel does not follow: another step marked than the one on screen, a passed one not "done".
// 3. Continue passes the Agents step with Claude Code signed out, or while it is still being asked.
// 4. Closed in the middle, it starts again from Welcome.
// 5. Back skips a step, or loses the ones passed.
// 6. Something goes online without a click for it: a gh command, a browser page, a repository or a file made in the
//    project's folder.
// 7. Ready does not say what was made, or Open Tars leads elsewhere than Tars, or the assistant comes back after it.
// 8. On a Tars that has agents it opens on Welcome instead of its list; Close does not go back; Change does not open its
//    step, or does not come back to the list.
// 9. (A15.) First project opened again with nothing left to add is a page of buttons that says nothing, or says that no
//    conversation was found, which is false.
// 10. The Agents step names other programs than Settings, Agents, one Tars cannot start yet, or gives a button to one
//    it cannot set up; or Settings has no way back to the assistant.
// Its artefact: values.json and one picture per state. Red on the parent, feat/v3-first-project: no page /setup. 10 is red on 7e25008ed3: Claude Code
// alone.
// 1 to 7, and 9, need the conversations' channels (PR 903) in the tree; 8 and 10 do not.
import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { launchSandboxed, recordValues } from './fixture.mjs';
import { SHOP_ID, claudeConversation, seed } from './first-start-home';
import { DEV_URL, apiPort } from './ports.mjs';
import { CLIS } from '../src/lib/clis';

const PORT = apiPort(32062);
const shot = (page: Page, name: string) => page.screenshot({ path: test.info().outputPath(`${name}.png`) });
const steps = (page: Page) => page.locator('[data-setup-step]').evaluateAll(all => all.map(li => [...li.children].map(c => c.textContent ?? '').join('|')));
const region = (page: Page, name: string) => page.getByRole('region', { name, exact: true });

async function open(home: string, at = ''): Promise<{ app: ElectronApplication; page: Page }> {
  const app: ElectronApplication = await launchSandboxed(electron, home, {
    newTars: true,
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: `${DEV_URL}${at}`, DOROTHY_API_PORT: PORT, DOROTHY_E2E: '1' },
  });
  // 6. Every page Tars asks the system to open.
  await app.evaluate(({ shell }) => {
    const seen: string[] = [];
    (globalThis as unknown as { opened: string[] }).opened = seen;
    shell.openExternal = (async (url: string) => { seen.push(url); }) as never;
  });
  return { app, page: await app.firstWindow() };
}

test('a new Tars is set up one step at a time, opens where it was left, and sends nothing online', async () => {
  test.setTimeout(6 * 60_000);
  const { home, bin, folder } = seed('assistant', (h, f) => claudeConversation(h, f('shop'), SHOP_ID));
  const shop = folder('shop');
  const values: Record<string, unknown> = {};
  let { app, page } = await open(home);
  try {
    // 1, 2. Welcome, over the whole window.
    await expect(region(page, 'Welcome')).toBeVisible({ timeout: 300_000 });
    await expect(page.getByRole('navigation')).toHaveCount(0);
    for (const route of ['/', '/chats', '/home']) {
      await page.goto(`${DEV_URL}${route}`, { waitUntil: 'domcontentloaded' });
      await expect(region(page, 'Welcome'), route).toBeVisible({ timeout: 90_000 });
    }
    values.welcome = await steps(page);
    expect(values.welcome).toEqual(['[>] 0  Welcome|', '[ ] 1  Agents|required', '[ ] 2  First project|required', '[ ] 3  Ready|']);
    await shot(page, '1-19-welcome');
    await page.getByRole('button', { name: 'Start' }).click();

    // 3. Claude Code signed in, read by itself.
    await expect(region(page, 'Agents')).toContainText('signed in', { timeout: 60_000 });
    await shot(page, 'agents');

    // 4. Closed here, then started again: the same step, Welcome still passed.
    await app.close();
    ({ app, page } = await open(home));
    await expect(region(page, 'Agents')).toBeVisible({ timeout: 300_000 });
    values.reopened = await steps(page);
    expect(values.reopened).toEqual(['[x] 0  Welcome|done', '[>] 1  Agents|required', '[ ] 2  First project|required', '[ ] 3  Ready|']);

    // 5. Back, one step, and forward again.
    await page.getByRole('button', { name: 'Back' }).click();
    await expect(region(page, 'Welcome')).toBeVisible();
    await page.getByRole('button', { name: 'Start' }).click();
    await region(page, 'Agents').getByRole('button', { name: 'Continue' }).click({ timeout: 60_000 });

    const project = region(page, 'First project');
    await project.getByRole('button', { name: 'Add 1 project' }).click({ timeout: 60_000 });
    await expect(project.getByRole('status')).toHaveText('1 project · 1 agent', { timeout: 60_000 });
    await expect(page.locator('[data-scene]')).toHaveAttribute('data-scene', 'team');
    await project.getByRole('button', { name: 'Continue' }).click();

    // 7. What was made, then Tars.
    await expect(region(page, 'Ready')).toContainText('Tars is ready');
    values.ready = await page.locator('[data-fact]').evaluateAll(all => all.map(li => [...li.querySelectorAll('span')].map(s => s.textContent)));
    expect(values.ready).toEqual([['Agents', 'claude'], ['Projects', '1 project · 1 agent']]);
    await shot(page, '1-86-ready');
    await page.getByRole('button', { name: 'Open Tars' }).click();
    await expect(page.getByRole('navigation').first()).toBeVisible({ timeout: 60_000 });
    for (const route of ['/chats', '/home']) {
      await page.goto(`${DEV_URL}${route}`, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('navigation').first()).toBeVisible({ timeout: 60_000 });
      await expect(page.locator('[data-setup-assistant]')).toHaveCount(0);
    }

    // 9. Its one project has agents now.
    await page.evaluate(() => (window as unknown as { next: { router: { push(to: string): void } } }).next.router.push('/setup'));
    await page.locator('[data-fact="project"]').getByRole('button', { name: 'Change' }).click({ timeout: 60_000 });
    await expect(project.getByRole('status').filter({ hasText: 'No other project' })).toHaveText('No other project in the last 30 days', { timeout: 60_000 });
    await expect(project).not.toContainText('No conversation');
    await expect(project.getByRole('button', { name: 'Choose a folder' })).toBeVisible();
    await shot(page, 'a15-no-other-project');
    await project.getByRole('button', { name: 'Continue' }).click();
    await expect(region(page, 'Setup assistant')).toBeVisible();

    // 6. Read last, once everything had the time to go.
    values.opened = await app.evaluate(() => (globalThis as unknown as { opened: string[] }).opened);
    expect(values.opened).toEqual([]);
    const launches = path.join(bin, 'launches.jsonl');
    values.launches = fs.existsSync(launches) ? fs.readFileSync(launches, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [];
    expect((values.launches as Array<{ cli: string }>).filter(l => l.cli === 'gh')).toEqual([]);
    expect(fs.readdirSync(shop)).toEqual([]);
  } finally {
    recordValues(values);
    await app.close().catch(() => {});
  }
});

test('with Claude Code signed out, the Agents step waits for the sign-in, which opens on its button only', async () => {
  test.setTimeout(6 * 60_000);
  const { home } = seed('assistant-out', () => {}, [], { signedIn: false });
  const { app, page } = await open(home);
  try {
    await page.getByRole('button', { name: 'Start' }).click({ timeout: 300_000 });
    const agents = region(page, 'Agents');
    // 3. Refused while it is asked, and once it has answered.
    await expect(agents.getByRole('button', { name: 'Continue' })).toBeDisabled();
    await expect(agents.getByRole('button', { name: 'Sign in' })).toBeVisible({ timeout: 60_000 });
    await expect(agents.getByRole('button', { name: 'Continue' })).toBeDisabled();
    await shot(page, 'agents-signed-out');
    expect(await app.evaluate(() => (globalThis as unknown as { opened: string[] }).opened)).toEqual([]);
  } finally {
    await app.close().catch(() => {});
  }
});

test('on a Tars that has agents, it is a list: Change opens a step and comes back, Close goes back', async () => {
  test.setTimeout(6 * 60_000);
  const now = new Date().toISOString();
  const { home, folder } = seed('assistant-list', () => {});
  const shop = folder('shop');
  const agent = (id: string, role: string) => ({ id, name: id, role, status: 'idle', projectPath: shop, provider: 'claude', permissionMode: 'auto', skills: [], output: [], createdAt: now, lastActivity: now });
  fs.writeFileSync(path.join(home, '.tars', 'projects.json'), JSON.stringify([shop]));
  fs.writeFileSync(path.join(home, '.tars', 'agents.json'), JSON.stringify({ version: 4, savedAt: now, agents: [agent('lead', 'orchestrator'), agent('maker', 'worker')] }));
  const values: Record<string, unknown> = {};
  const { app, page } = await open(home, '/settings');
  try {
    await expect(page.getByRole('navigation').first()).toBeVisible({ timeout: 300_000 });
    // 10. The programs of Settings, Agents, in its order: the ones found, then the others, folded.
    const rows = page.locator('[data-provider-group="Coding agents"] [data-provider-row]');
    await page.locator('[data-settings-page="agents"]').click();
    await expect(page.getByText('checking', { exact: true })).toHaveCount(0, { timeout: 60_000 });
    await page.getByRole('button', { name: /not installed/ }).click();
    values.settings = await rows.evaluateAll(all => all.map(r => r.getAttribute('data-provider-row')));
    await page.locator('[data-settings-page="general"]').click();
    await page.locator('[data-settings-row]', { hasText: 'Setup assistant' }).getByRole('button', { name: 'Open' }).click();
    // 8. The list, every step passed.
    const list = region(page, 'Setup assistant');
    await expect(list).toBeVisible({ timeout: 60_000 });
    values.steps = await steps(page);
    expect((values.steps as string[]).every(s => s.startsWith('[x]') && s.endsWith('|done'))).toBe(true);
    await expect(list.locator('[data-fact="project"]')).toContainText('1 project · 1 agent');
    await expect(list.locator('[data-fact="agents"]')).toContainText('claude', { timeout: 60_000 });
    await shot(page, '1-20-list');
    await list.locator('[data-fact="agents"]').getByRole('button', { name: 'Change' }).click();
    const programs = region(page, 'Agents').locator('[data-agent]');
    await expect(programs.filter({ hasText: 'checking' })).toHaveCount(0, { timeout: 60_000 });
    values.programs = await programs.evaluateAll(all => all.map(r => [r.getAttribute('data-agent'), r.querySelector('[data-agent-state]')?.textContent]));
    const ids = (values.programs as string[][]).map(([id]) => id);
    expect(ids).toEqual(CLIS.filter(c => !c.soon && !c.retired).map(c => c.id));
    expect((values.settings as string[]).filter(id => CLIS.some(c => c.id === id)).sort()).toEqual([...ids].sort());
    expect((values.programs as string[][]).find(([id]) => id === 'codex')?.[1]).toBe('installed · 0.163.0');
    await expect(programs.getByRole('button'), 'Claude Code is signed in').toHaveCount(0);
    await shot(page, 'agents-list');
    await region(page, 'Agents').getByRole('button', { name: 'Continue' }).click({ timeout: 60_000 });
    await expect(list).toBeVisible();
    await list.getByRole('button', { name: 'Close' }).click();
    await expect(page).toHaveURL(/\/settings/);
    await expect(list).toHaveCount(0);
  } finally {
    recordValues(values);
    await app.close().catch(() => {});
  }
});
