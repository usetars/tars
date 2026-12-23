// E2E: the first project, on one screen (3.0.0, BAC-715; frames `A1` to `A7 · First project` of
// design/b/first-launch.pen): a new Tars, Claude Code signed in, reads the last 30 days of conversations and adds the
// folders they were in, each with its orchestrator and one agent per conversation, in one click.
//
// The sandbox home holds, as the CLIs write them (the formats of e2e/resume-30-days.spec.ts, claude 2.1.345 and codex
// 0.163): two Claude Code conversations in ~/work/shop, one of them of an account Tars does not have, a codex one in
// ~/work/api, and one whose folder is the home itself. claude and codex are stand-ins that record each launch.
//
// How it can fail (written after the screen, never run yet):
// 1. The first run still asks for a folder: nothing found is shown, or a folder that cannot be a project is offered.
// 2. The projects are not ticked, or the count, the button and the list disagree once one is unticked.
// 3. The conversation of an account Tars does not have is counted as an agent, and not said with its Sign in.
// 4. The click adds something else than what is ticked: a project, an orchestrator or an agent more or less, an agent
//    on another conversation than its own.
// 5. Adding starts a CLI: every agent is made asleep, nothing runs before the user asks.
// 6. The screen is gone before what was made is read, or stays after Continue.
// 7. With no conversation, nothing leads on: no folder to choose, or a button that adds nothing.
// 8. Back leads nowhere: it shows the step before.
//    Or a project added to Tars before, with no agent and no conversation, is not in the list.
// 9. A source that cannot be read is silent, says a path or a code on the screen, or Try again reads nothing again.
// 10. With 38 folders, the ones under the list are not said, the filter keeps the others, or Untick all leaves some.
// 11. A project main refuses at the click vanishes from the list, or is counted (frame A8). A filter that finds nothing
//     leaves a hole, or cannot be cleared (A10).
// Its artefact: values.json and one picture per state (a1, a2-unticked, a7, a3, a4, a6).
// Red on train/assembly-300-b cff480e37e: no region "First project".
import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { CODEX_ID, DAY, HOME_ID, OTHER_ID, SHOP_ID, THEIRS, claudeConversation, codexConversation, seed } from './first-start-home';
import { launchSandboxed, recordValues } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

const PORT = apiPort(32061);
type Agent = { name?: string; provider?: string; role?: string; projectPath: string; resumableSessionId?: string; status: string };

async function open(home: string): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await launchSandboxed(electron, home, {
    newTars: true,
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: `${DEV_URL}/chats`, DOROTHY_API_PORT: PORT, DOROTHY_E2E: '1' },
  });
  const page = await app.firstWindow();
  // The setup assistant opens on its own (e2e/setup-assistant.spec.ts drives it): Welcome, then Claude signed in.
  await page.getByRole('button', { name: 'Start' }).click({ timeout: 300_000 });
  await page.getByRole('region', { name: 'Agents' }).getByRole('button', { name: 'Continue' }).click({ timeout: 60_000 });
  await expect(page.getByRole('region', { name: 'First project' })).toBeVisible();
  return { app, page };
}
const agentsOf = (page: Page) => page.evaluate(() =>
  (window as unknown as { electronAPI: { agent: { list(): Promise<unknown[]> } } }).electronAPI.agent.list()) as Promise<Agent[]>;
const rowsOf = (page: Page) => page.locator('[data-project]').evaluateAll(rows =>
  rows.map(r => ({ folder: r.getAttribute('data-project'), ticked: r.getAttribute('aria-checked') === 'true', count: r.lastElementChild?.textContent ?? '' })));
const shot = (page: Page, name: string) => page.screenshot({ path: test.info().outputPath(`${name}.png`) });

test('the projects of the last 30 days are found, ticked, and added in one click with their agents asleep', async () => {
  test.setTimeout(6 * 60_000);
  const { home, bin, folder } = seed('found', (h, f) => {
    claudeConversation(h, f('shop'), SHOP_ID);
    claudeConversation(h, f('shop'), OTHER_ID, { org: THEIRS });
    claudeConversation(h, h, HOME_ID);
    codexConversation(h, f('api'));
  });
  const shop = folder('shop');
  const api = folder('api');
  const values: Record<string, unknown> = {};
  const { app, page } = await open(home);
  try {
    const screen = page.getByRole('region', { name: 'First project' });
    // 1, 2, 3. The two folders, ticked, the newest first; the home is not offered; the other account's is waiting.
    await expect(screen).toContainText('last 30 days · 2 of 2 picked', { timeout: 60_000 });
    values.rows = await rowsOf(page);
    expect(values.rows).toEqual([
      { folder: shop, ticked: true, count: '1 agent · 1 waiting' },
      { folder: api, ticked: true, count: '1 agent' },
    ]);
    await expect(screen).toContainText('Another Claude account · 1 conversation');
    await expect(screen.getByRole('button', { name: 'Sign in' })).toBeVisible();
    values.chips = await page.locator('[data-source]').evaluateAll(all => all.map(c => c.getAttribute('data-state')));
    expect(new Set(values.chips as string[])).toEqual(new Set(['read']));
    values.orchestrator = await page.locator('[data-orchestrator]').innerText();
    expect(values.orchestrator).toMatch(/^Orchestrator\s+claude · /);
    await shot(page, 'a1');

    // 2. Unticked: the count and the button follow; ticked again, both come back.
    const apiRow = screen.getByRole('checkbox', { name: /^api, / });
    await apiRow.click();
    await expect(apiRow).toHaveAttribute('aria-checked', 'false');
    await expect(screen).toContainText('last 30 days · 1 of 2 picked');
    await expect(screen.getByRole('button', { name: 'Add 1 project' })).toBeEnabled();
    await shot(page, 'a2-unticked');
    await apiRow.click();

    // 4, 5, 6. Added: what was made is said, and stays until Continue.
    await screen.getByRole('button', { name: 'Add 2 projects' }).click();
    await expect(screen.getByRole('status')).toHaveText('2 projects · 2 agents', { timeout: 60_000 });
    await expect(screen.getByRole('alert')).toHaveCount(0);
    expect(await page.locator('[data-added]').evaluateAll(all => all.map(r => r.getAttribute('data-added')))).toEqual([shop, api]);
    await shot(page, 'a7');
    const agents = (await agentsOf(page)).map(a => ({ project: a.projectPath, role: a.role ?? 'worker', provider: a.provider, session: a.resumableSessionId ?? null }));
    values.agents = agents;
    for (const [project, provider, session] of [[shop, 'claude', SHOP_ID], [api, 'codex', CODEX_ID]]) {
      const here = agents.filter(a => a.project === project);
      expect(here.filter(a => a.role === 'orchestrator')).toHaveLength(1);
      expect(here.filter(a => a.role !== 'orchestrator')).toEqual([{ project, role: 'worker', provider, session }]);
    }
    expect(agents).toHaveLength(4);
    values.projects = JSON.parse(fs.readFileSync(path.join(home, '.tars', 'projects.json'), 'utf8'));
    expect([...values.projects as string[]].sort()).toEqual([shop, api].sort());

    await screen.getByRole('button', { name: 'Continue' }).click();
    await expect(screen).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Ready' })).toBeVisible();
    // 5. Read last, once everything above had the time to start one.
    values.launches = fs.existsSync(path.join(bin, 'launches.jsonl')) ? fs.readFileSync(path.join(bin, 'launches.jsonl'), 'utf8') : '';
    expect(values.launches).toBe('');
  } finally {
    recordValues(values);
    await app.close().catch(() => {});
  }
});

test('with no conversation, a folder is chosen and added alone, and Back shows the step before', async () => {
  test.setTimeout(6 * 60_000);
  const { home, folder } = seed('none', () => {});
  const fresh = folder('fresh');
  const values: Record<string, unknown> = {};
  const { app, page } = await open(home);
  try {
    const screen = page.getByRole('region', { name: 'First project' });
    // 7. Nothing found: said, with a folder to choose, and nothing to continue with.
    await expect(screen).toContainText('No conversation in the last 30 days', { timeout: 60_000 });
    await expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();
    await shot(page, 'a3');

    // 8. Back, and what it shows.
    await screen.getByRole('button', { name: 'Back' }).click();
    await page.getByRole('region', { name: 'Agents' }).getByRole('button', { name: 'Continue' }).click();
    await expect(screen).toContainText('No conversation in the last 30 days', { timeout: 60_000 });

    await app.evaluate(({ dialog }, picked) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [picked] })) as never;
    }, fresh);
    await screen.getByRole('button', { name: 'Choose a folder' }).click();
    await expect(screen).toContainText('last 30 days · 1 of 1 picked');
    values.rows = await rowsOf(page);
    expect(values.rows).toEqual([{ folder: fresh, ticked: true, count: '' }]);
    await screen.getByRole('button', { name: 'Add 1 project' }).click();
    await expect(screen.getByRole('status')).toHaveText('1 project', { timeout: 60_000 });
    values.agents = (await agentsOf(page)).map(a => ({ project: a.projectPath, role: a.role }));
    expect(values.agents).toEqual([{ project: fresh, role: 'orchestrator' }]);
  } finally {
    recordValues(values);
    await app.close().catch(() => {});
  }
});

test('with every project gone since they were listed, the list stays and each row says why', async () => {
  test.setTimeout(6 * 60_000);
  const { home, folder } = seed('all-refused', (h, f) => claudeConversation(h, f('shop'), SHOP_ID));
  const { app, page } = await open(home);
  try {
    const screen = page.getByRole('region', { name: 'First project' });
    await expect(screen).toContainText('1 of 1 picked', { timeout: 60_000 });
    fs.rmdirSync(folder('shop'));
    await screen.getByRole('button', { name: 'Add 1 project' }).click();
    // 11. Nothing was added: no summary, no block above, the reason in the row.
    await expect(page.locator('[data-project][data-refused]')).toContainText('not found', { timeout: 60_000 });
    await expect(screen.getByRole('alert')).toHaveCount(0);
    await expect(page.locator('[data-added]')).toHaveCount(0);
    await expect(screen.getByRole('button', { name: 'Back' })).toBeEnabled();
    expect(await agentsOf(page)).toEqual([]);
    await shot(page, 'a8-all');
  } finally {
    await app.close().catch(() => {});
  }
});

test('a project gone since it was listed stays in the list with its reason, and is not counted', async () => {
  test.setTimeout(6 * 60_000);
  const { home, folder } = seed('refused', (h, f) => { claudeConversation(h, f('shop'), SHOP_ID); codexConversation(h, f('api')); });
  const values: Record<string, unknown> = {};
  const { app, page } = await open(home);
  try {
    const screen = page.getByRole('region', { name: 'First project' });
    await expect(screen).toContainText('2 of 2 picked', { timeout: 60_000 });
    fs.rmdirSync(folder('api'));
    await screen.getByRole('button', { name: 'Add 2 projects' }).click();
    // 11. Main refuses the folder: its row says so, the line above counts the other one alone.
    await expect(screen.getByRole('status')).toHaveText('1 project · 1 agent', { timeout: 60_000 });
    const gone = page.locator('[data-refused]');
    await expect(gone).toHaveCount(1);
    values.refused = await gone.innerText();
    expect(values.refused).toMatch(/^api\s[\s\S]*not found$/);
    await expect(page.locator('[data-added]')).toHaveCount(1);
    await expect(screen.getByRole('button', { name: 'Back' })).toHaveCount(0);
    await shot(page, 'a8');
  } finally {
    recordValues(values);
    await app.close().catch(() => {});
  }
});

test('a source that cannot be read is named, and Try again reads it', async () => {
  // chmod does not close a folder on Windows, nor to root.
  test.skip(process.platform === 'win32' || process.getuid?.() === 0, 'no folder can be closed to its own reader here');
  test.setTimeout(6 * 60_000);
  const { home } = seed('unread', (h, f) => { claudeConversation(h, f('shop'), SHOP_ID); codexConversation(h, f('api')); }, ['harbor']);
  const sessions = path.join(home, '.codex', 'sessions');
  fs.chmodSync(sessions, 0o000);
  const values: Record<string, unknown> = {};
  let app: ElectronApplication | undefined;
  try {
    const opened = await open(home);
    app = opened.app;
    const { page } = opened;
    const screen = page.getByRole('region', { name: 'First project' });
    // 9. Said in words; what was read is there all the same.
    await expect(screen.getByRole('alert')).toHaveText('Codex could not be read · permission denied', { timeout: 60_000 });
    await expect(screen).toContainText('last 30 days · 2 of 2 picked');
    values.before = await rowsOf(page);
    expect((values.before as Array<{ folder: string }>).map(r => path.basename(r.folder))).toEqual(['harbor', 'shop']);
    await shot(page, 'a4');
    fs.chmodSync(sessions, 0o755);
    await screen.getByRole('button', { name: 'Try again' }).click();
    await expect(screen).toContainText('last 30 days · 3 of 3 picked', { timeout: 60_000 });
    await expect(screen.getByRole('alert')).toHaveCount(0);
    values.after = await rowsOf(page);
  } finally {
    fs.chmodSync(sessions, 0o755);
    recordValues(values);
    await app?.close().catch(() => {});
  }
});

test('38 folders: the ones under the list are counted, the filter finds one, Untick all leaves none', async () => {
  test.setTimeout(6 * 60_000);
  const { home } = seed('many', (h, f) => {
    for (let i = 0; i < 38; i++) {
      const n = String(i).padStart(2, '0');
      claudeConversation(h, f(`project-${n}`), `5b1d2c3e-9999-4aaa-8bbb-0000000000${n}`, { ago: DAY + i * 60_000 });
    }
  });
  const values: Record<string, unknown> = {};
  const { app, page } = await open(home);
  try {
    const screen = page.getByRole('region', { name: 'First project' });
    // 10. Ten rows in sight, seven in a window under 1600 wide, as frame A6 at its sizes.
    await expect(screen).toContainText('last 30 days · 38 of 38 picked', { timeout: 60_000 });
    const inSight = (await page.evaluate(() => window.innerWidth)) >= 1600 ? 10 : 7;
    await expect(page.locator('[data-below]')).toHaveText(`${38 - inSight} more`);
    await shot(page, 'a6');
    await page.getByRole('checkbox', { name: /^project-37, / }).scrollIntoViewIfNeeded();
    await expect(page.locator('[data-below]')).toHaveCount(0);

    await screen.getByRole('textbox', { name: 'Filter the projects' }).fill('project-21');
    await expect(page.locator('[data-project]')).toHaveCount(1);
    await expect(screen).toContainText('38 of 38 picked');
    // 11. Nothing found, said; the cross brings them back.
    await screen.getByRole('textbox', { name: 'Filter the projects' }).fill('zephyr');
    await expect(screen.getByText('Nothing found', { exact: true })).toBeVisible();
    await shot(page, 'a10');
    await screen.getByRole('button', { name: 'Clear the filter' }).click();
    await expect(page.locator('[data-project]')).toHaveCount(38);

    await screen.getByRole('button', { name: 'Untick all' }).click();
    await expect(screen).toContainText('0 of 38 picked');
    values.ticked = (await rowsOf(page)).filter(r => r.ticked).length;
    expect(values.ticked).toBe(0);
    await expect(screen.getByRole('button', { name: 'Add projects' })).toBeDisabled();
    await expect(screen.getByRole('button', { name: 'Tick all' })).toBeVisible();
  } finally {
    recordValues(values);
    await app.close().catch(() => {});
  }
});
