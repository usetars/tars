// E2E: the setup assistant (3.0.0, DES-198, BAC-1107; frames 1.19, 1.20, 1.86 and A1 to A7 of design/b/first-launch.pen):
// a new Tars opens on it, over the whole window, one step at a time, up to Open Tars; then it is a list.
//
// How it can fail (written after the screen, never run yet):
// 1. A new Tars does not open on it, at the address the app itself starts on (Home) or on Workspace or Chats, or shows the
//    app's sidebar beside it. Home is written before its code, in the 3.0.0 assembly c: red there until Home asks too.
// 2. The left panel does not follow: another step marked than the one on screen, a passed one not "done".
// 3. Continue waits for Claude Code, or for any one program in particular; or it opens with none ready, or stays closed
//    without a word of why. Codex alone is enough, so is a server of models, so is a provider's key.
// 4. Closed in the middle, it starts again from Welcome.
// 5. Back skips a step, or loses the ones passed.
// 6. Something goes online without a click for it: a gh command, a browser page, a repository or a file made in the
//    project's folder.
// 7. Ready does not say what was made, or Open Tars leads elsewhere than Tars, or the assistant comes back after it.
// 8. On a Tars that has agents it opens on Welcome instead of its list; Close does not go back; Change does not open its
//    step, or does not come back to the list.
// 9. (A15.) First project opened again with nothing left to add is a page of buttons that says nothing, or says that no
//    conversation was found, which is false.
// 10. The Agents step leaves out a program of Settings, Agents; or Settings has no way back to the assistant.
// 11. One program is told apart (the owner, 23/12: "Il n'y a pas Claude et autres"; Hermes is "un agent comme un autre"):
//    the same fact in other words, another button for the same state, or an order that is not the frames'.
// 12. Cursor, GitHub Copilot, Devin or Mistral Vibe, which Tars cannot start yet, are missing, or have a button.
// 13. The page behind a row is another one for Claude Code than for the others; a second account is offered where the
//    program has none; a key is not kept, or is shown again.
// 14. A key, or a server of models, counts as ready with no program on this computer that can use it.
// 15. Hermes, or another program Tars does not start, is read anywhere but in main's own list of sign-ins; linked on another
//    machine that does not answer, it is said installed, not installed or signed out, or anything but "no answer".
// Its artefact: values.json and one picture per state. Red on the parent, feat/v3-first-project: no page /setup. 10 is red on 7e25008ed3: Claude Code
// alone.
// 1 to 7, and 9, need the conversations' channels (PR 903) in the tree; 8 and 10 do not.
import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { launchSandboxed, recordValues } from './fixture.mjs';
import { SHOP_ID, claudeConversation, computer, onPath, seed, type Found } from './first-start-home';
import { DEV_URL, apiPort } from './ports.mjs';
import { CLIS } from '../src/lib/clis';
import { PROGRAMS } from '../src/lib/setup-programs';

const PORT = apiPort(32062);
const shot = (page: Page, name: string) => page.screenshot({ path: test.info().outputPath(`${name}.png`) });
const steps = (page: Page) => page.locator('[data-setup-step]').evaluateAll(all => all.map(li => [...li.children].map(c => c.textContent ?? '').join('|')));
const region = (page: Page, name: string) => page.getByRole('region', { name, exact: true });

/** Claude Code's and codex's stand-ins, where the seed put them. */
const cliPaths = (home: string) => (JSON.parse(fs.readFileSync(path.join(home, '.tars', 'app-settings.json'), 'utf8')) as { cliPaths: { claude: string; codex: string } }).cliPaths;

/** The page behind a program's row: its steps, as they read. */
const detail = (page: Page) => page.locator('[data-program-step]').evaluateAll(all => all.map(li => ({
  title: li.querySelector('[data-step-title]')?.textContent ?? '', mark: li.getAttribute('data-mark'), text: li.querySelector('[data-step-text]')?.textContent ?? '',
  aside: li.querySelector('[data-step-aside]')?.textContent ?? '',
})));

async function open(home: string, at = '', found?: Found): Promise<{ app: ElectronApplication; page: Page }> {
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
  const { claude, codex } = cliPaths(home);
  const page = await app.firstWindow();
  await computer(app, found ?? { paths: { claude, codex } });
  await page.reload({ waitUntil: 'domcontentloaded' });
  return { app, page };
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
    await expect(region(page, 'Agents')).toContainText('ready · 2.1.345', { timeout: 60_000 });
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
    expect(values.ready).toEqual([['Agents', 'claude, codex'], ['Projects', '1 project · 1 agent']]);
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

test('any one ready program opens the way on, whichever it is, and none says why it is closed', async () => {
  test.setTimeout(8 * 60_000);
  const { home } = seed('assistant-any', () => {}, [], { signedIn: false });
  const { claude, codex } = cliPaths(home);
  const { app, page } = await open(home, '', { paths: { claude } });
  const values: Record<string, unknown> = {};
  const agents = region(page, 'Agents');
  const row = (id: string) => agents.locator(`[data-agent="${id}"]`);
  const next = agents.getByRole('button', { name: 'Continue' });
  /** The same Tars on another computer: what it finds there, read again. */
  const on = async (found: Found) => {
    await computer(app, found);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(agents).toBeVisible({ timeout: 90_000 });
    await expect(agents.locator('[data-agent-state]').filter({ hasText: 'checking' })).toHaveCount(0, { timeout: 60_000 });
  };
  try {
    await page.getByRole('button', { name: 'Start' }).click({ timeout: 300_000 });
    // 3. None: closed, and the button says why, the page nothing more.
    await expect(row('claude').locator('[data-agent-state]')).toHaveText('not signed in', { timeout: 60_000 });
    await expect(agents.locator('[data-agent-state]').filter({ hasText: 'checking' })).toHaveCount(0, { timeout: 60_000 });
    await expect(next).toBeDisabled();
    await expect(agents.locator('[data-agents-count]')).toHaveText('0 of 27 ready');
    // 15. The seed links a Hermes that does not answer, and none is on this computer.
    await expect(row('hermes').locator('[data-agent-state]')).toHaveText('no answer', { timeout: 60_000 });
    await row('hermes').getByRole('button', { name: 'Details' }).click();
    values.hermes = await detail(page);
    expect(values.hermes).toEqual([{ title: '1  Install', mark: 'done', text: '', aside: '' }, { title: '2  Sign in', mark: 'refused', text: 'no answer', aside: '' }]);
    await shot(page, 'hermes-no-answer');
    await agents.getByRole('button', { name: 'All agents' }).click();
    await expect(agents.getByText('One ready agent is enough to continue')).toBeHidden();
    await shot(page, '1-29-none-ready');
    await next.hover();
    await expect(page.getByRole('tooltip')).toHaveText('One ready agent is enough to continue');
    await shot(page, '1-29-why');
    // 6. The way to its sign-in is a page of Tars's: nothing online yet.
    await row('claude').getByRole('button', { name: 'Sign in' }).click();
    await expect(agents.getByRole('heading', { name: 'claude', exact: true })).toBeVisible();
    values.claude = await detail(page);
    await shot(page, '1-33-claude-signed-out');
    expect(await app.evaluate(() => (globalThis as unknown as { opened: string[] }).opened)).toEqual([]);

    // 3, 13. Codex alone, signed in on its own word; then with a key.
    await on({ paths: { codex } });
    await expect(row('claude').locator('[data-agent-state]')).toHaveText('not installed');
    await expect(row('codex').locator('[data-agent-state]')).toHaveText('ready · 0.163.0');
    await expect(next).toBeEnabled();
    await expect(next).not.toHaveAttribute('aria-disabled', 'true');
    await row('codex').getByRole('button', { name: 'Details' }).click();
    await agents.getByLabel('Codex API key').fill('not-a-real-key');
    await agents.getByRole('button', { name: 'Save' }).click();
    await expect(agents.locator('[data-program-step]').nth(1).locator('[data-step-text]')).toHaveText('key set', { timeout: 30_000 });
    await shot(page, '1-39-codex-key');
    await agents.getByRole('button', { name: 'All agents' }).click();
    await expect(row('codex').locator('[data-agent-state]')).toHaveText('ready · 0.163.0 · key set');
    await expect(agents.locator('[data-agents-count]')).toHaveText('1 of 27 ready');

    // 3, 14. A server of models alone: the programs it runs on, none of them signed in.
    await on({ paths: { claude }, ollama: true });
    await expect(row('claude').locator('[data-agent-state]')).toHaveText('not signed in');
    await expect(row('ollama').locator('[data-agent-state]')).toHaveText('ready');
    await expect(next).toBeEnabled();
    // 14. Nothing to run them: it does not count.
    await on({ paths: {}, ollama: true });
    await expect(row('ollama').locator('[data-agent-state]')).toHaveText('claude is not installed');
    await expect(next).toBeDisabled();

    // 3, 14. A provider's key alone.
    await on({ paths: { claude } });
    await expect(next).toBeDisabled();
    await expect(row('keys').locator('[data-agent-state]')).toHaveText('no key');
    await row('keys').getByRole('button', { name: 'Add a key' }).click();
    const providers = agents.locator('[data-key-provider]');
    values.providers = await providers.evaluateAll(all => all.map(p => [...p.querySelectorAll('span')].map(x => x.textContent).filter(Boolean).join('|')));
    expect(values.providers).toHaveLength(12);
    await shot(page, '1-58-providers');
    await providers.filter({ hasText: 'DeepSeek' }).getByRole('button', { name: 'DeepSeek' }).click();
    await agents.getByLabel('DeepSeek API key').fill('not-a-real-key');
    await agents.getByRole('button', { name: 'Save' }).click();
    await expect(providers.filter({ hasText: 'DeepSeek' })).toContainText('key set', { timeout: 30_000 });
    await expect(agents).not.toContainText('not-a-real-key');
    await shot(page, '1-60-key-set');
    await agents.getByRole('button', { name: 'All agents' }).click();
    await expect(row('keys').locator('[data-agent-state]')).toHaveText('ready · DeepSeek');
    await expect(next).toBeEnabled();
    await next.click();
    await expect(region(page, 'First project')).toBeVisible({ timeout: 60_000 });
  } finally {
    recordValues(values);
    await app.close().catch(() => {});
  }
});

test('every program has the same row and the same page, and one Tars cannot start has no button', async () => {
  test.setTimeout(6 * 60_000);
  const { home, bin } = seed('assistant-same', () => {});
  const { claude, codex } = cliPaths(home);
  // 11, 12. All of them on this computer: Claude Code's stand-in, and for the others one that answers a version.
  const driven = CLIS.filter(c => !c.soon && !c.retired);
  const paths = Object.fromEntries(driven.map(c => [c.pathKey as string, c.id === 'claude' ? claude : codex]));
  // 15. Main finds these two on the PATH itself, as it does on a real computer.
  onPath(bin, 'hermes', 'Hermes 0.23.4');
  onPath(bin, 'vibe', 'vibe 1.1.0');
  const { app, page } = await open(home, '', { paths });
  const values: Record<string, unknown> = {};
  const agents = region(page, 'Agents');
  const row = (id: string) => agents.locator(`[data-agent="${id}"]`);
  try {
    await page.getByRole('button', { name: 'Start' }).click({ timeout: 300_000 });
    await expect(row('claude').locator('[data-agent-state]')).toHaveText('ready · 2.1.345', { timeout: 60_000 });
    await expect(agents.locator('[data-agent-state]').filter({ hasText: 'checking' })).toHaveCount(0, { timeout: 60_000 });
    values.rows = await agents.locator('[data-agent]').evaluateAll(all => all.map(r => [r.getAttribute('data-agent'), r.querySelector('[data-agent-state]')?.textContent, r.querySelector('button')?.textContent ?? null]));
    const rows = values.rows as Array<[string, string, string | null]>;
    expect(rows.map(([id]) => id)).toEqual(PROGRAMS.map(p => p.id));
    // 11. One word for one fact, Hermes included; 12. none of the four has a button.
    const signedIn = (id: string) => id === 'claude' || id === 'codex';
    for (const c of driven.filter(d => d.id !== 'claude')) expect(rows.find(([id]) => id === c.id)?.slice(1), c.id).toEqual([`${signedIn(c.id) ? 'ready' : 'installed'} · 0.163.0`, 'Details']);
    expect(rows.find(([id]) => id === 'hermes')?.slice(1)).toEqual(['installed · 0.23.4', 'Details']);
    expect(rows.filter(([id]) => ['cursor', 'copilot', 'devin', 'vibe'].includes(id))).toEqual([
      ['cursor', 'not installed', null], ['copilot', 'not installed', null], ['devin', 'not installed', null], ['vibe', 'installed · 1.1.0', null],
    ]);
    await expect(page.getByText('Set up', { exact: true })).toHaveCount(0);
    for (const [width, height] of [[1200, 800], [1600, 1000], [2560, 1440]] as const) {
      await page.setViewportSize({ width, height });
      await shot(page, `1-30-${width}`);
    }
    await page.setViewportSize({ width: 1200, height: 800 });

    // 13. The same page behind each of them.
    const pages: Record<string, unknown> = {};
    for (const id of [...driven.map(c => c.id), 'hermes']) {
      await row(id).getByRole('button', { name: 'Details' }).click();
      const said = await detail(page);
      pages[id] = said;
      expect(said.map(s => s.mark), id).toEqual(['done', signedIn(id) ? 'done' : 'now']);
      expect(said[0].title, id).toBe('1  Install');
      expect(said[1].title, id).toMatch(/^2 {2}/);
      expect(said[1].aside, id).toBe(signedIn(id) ? '' : 'sign-in unknown');
      await agents.getByRole('button', { name: 'All agents' }).click();
    }
    values.pages = pages;
    // 13. A second account, where the program allows one: not on a Windows build yet (lib/claude-accounts-offered.ts).
    await row('claude').getByRole('button', { name: 'Details' }).click();
    await expect(agents.locator('[data-program-account]')).toHaveCount(1);
    await expect(agents.getByRole('button', { name: 'Add an account' })).toHaveCount(process.platform === 'win32' ? 0 : 1);
    await shot(page, '1-61-claude-account');
  } finally {
    recordValues(values);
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
    expect(ids).toEqual(PROGRAMS.map(p => p.id));
    for (const id of (values.settings as string[]).filter(s => CLIS.some(c => c.id === s))) expect(ids, id).toContain(id);
    expect((values.programs as string[][]).find(([id]) => id === 'codex')?.[1]).toBe('ready · 0.163.0');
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
