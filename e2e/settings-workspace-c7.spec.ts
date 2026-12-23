import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, listenForErrors, recordValues, removeHome, seedSandbox, splashGone, stepShot } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * Settings, Workspace after chapter c7 of the redesign of 18 December (#960; frames 7.01 to 7.11 of
 * design/settings-1812/c7-workspace.pen): the Git page writes Claude Code's own `includeCoAuthoredBy` the moment its
 * switch is flipped, and the Memory page shows each source's real state. Written by Tars-QA-2 from what the Audit
 * required of #960 (reports/audit-pr960.md, B1 and BAS 3), Tars-Design-3's own proof having been lost.
 *
 * How it fails, written before the run:
 * 1. Git, B1: the switch turned on, Memory opened, Git opened again, and the switch reads off (the page drew it from the
 *    snapshot it read when Settings opened), while ~/.claude/settings.json says on: the agents add the line to their
 *    commits and the page says they do not. Or the file was never written, or written with other keys changed.
 * 2. Memory, BAS 3: gbrain on with no address reads off and cannot be turned off from the page, so memoryGbrainEnabled
 *    stays true for good; or it reads on but says nothing of the missing address; or, turned off, still reads on.
 * 3. Git, a write that fails: the switch reads as saved, or the failure says nothing in its row, or nothing offers to
 *    try again; or Retry writes something other than the value shown, or the row still says "not saved" once it is.
 * 4. Anything uncaught on the page.
 *
 * Red on the shell (84fa9889b2: no switch named "Add Claude as co-author", a page Save), green with #960 (b76b571cbf,
 * the owner's series 2 of 18/12: one switch per source, nothing under a row but 2.1.0's consents). Adapted to it by
 * Tars-Design-3 from QA's first version (e06a22edf5), which held #960 at fb5f8556b8.
 * The artefact: values.json (the file and the settings as each step left them), the screenshots and the trace.
 * Reproduce: npx playwright test e2e/settings-workspace-c7.spec.ts
 */

const PORT = apiPort(31694);

function seed(): { home: string; claudeDir: string; claudeSettings: string; appSettings: string } {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-workspace-c7-')));
  seedSandbox(home);
  const claudeDir = path.join(home, '.claude');
  fs.mkdirSync(claudeDir, { recursive: true });
  const claudeSettings = path.join(claudeDir, 'settings.json');
  // Keys of the user's own that a write of the one switch must leave as they are.
  fs.writeFileSync(claudeSettings, JSON.stringify({ includeCoAuthoredBy: false, model: 'opus', theme: 'dark' }, null, 2));
  const appSettings = path.join(home, '.tars', 'app-settings.json');
  const app = JSON.parse(fs.readFileSync(appSettings, 'utf8'));
  // BAS 3: gbrain left on by an earlier version, its address since emptied.
  fs.writeFileSync(appSettings, JSON.stringify({ ...app, memoryGbrainEnabled: true, memoryGbrainMcpUrl: '' }, null, 2));
  return { home, claudeDir, claudeSettings, appSettings };
}

const readJson = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
const page_ = (page: Page, id: string) => page.getByTestId('settings-nav').locator(`[data-settings-page="${id}"]`);
// Git is a block of the Agents tab since 3.0.0, and Memory the third tab of Extensions.
const toMemory = async (page: Page) => {
  await page_(page, 'extensions').click();
  await page.getByRole('tab', { name: 'Memory', exact: true }).click();
};

test('settings, workspace: git keeps its switch across pages and says a failed write, gbrain on without an address can be turned off', async () => {
  test.setTimeout(240_000);
  const s = seed();
  const values: Record<string, unknown> = {};
  const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };
  const errors: string[] = [];
  let app: ElectronApplication | undefined;
  try {
    app = await launchSandboxed(electron, s.home, {
      env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: PORT, DOROTHY_E2E: '1' },
    });
    const page = await app.firstWindow();
    listenForErrors(page, errors);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${DEV_URL}/settings?section=git`, { waitUntil: 'domcontentloaded' });
    await splashGone(page);

    const git = page.locator('#settings-block-git');
    const coAuthor = git.getByRole('switch', { name: 'Add Claude as co-author', exact: true });
    const trailer = git.locator('[data-commit-trailer]');

    // 1. On, written alone; Memory, then Git again: still on, as the file is.
    await expect(coAuthor).toHaveAttribute('aria-checked', 'false', { timeout: 60_000 });
    await expect(trailer).toHaveCount(0);
    // What the file holds just before: whatever the app itself keeps in it, the switch's write changes its one key.
    const before = readJson(s.claudeSettings);
    await coAuthor.click();
    await expect.poll(() => readJson(s.claudeSettings).includeCoAuthoredBy, { timeout: 15_000 }).toBe(true);
    await expect(trailer).toHaveText('Co-Authored-By: Claude <noreply@anthropic.com>');
    const written = readJson(s.claudeSettings);
    expect(written, 'the one key written, the others as they were').toEqual({ ...before, includeCoAuthoredBy: true });
    expect(written).toMatchObject({ model: 'opus', theme: 'dark' });
    await toMemory(page);
    await expect(page.locator('#settings-block-memory')).toBeVisible({ timeout: 15_000 });
    await page_(page, 'agents').click();
    await expect(coAuthor, 'B1: back on Git, the switch reads what the file says').toHaveAttribute('aria-checked', 'true', { timeout: 15_000 });
    await expect(trailer).toBeVisible();
    keep({ afterRoundTrip: { file: readJson(s.claudeSettings), switch: await coAuthor.getAttribute('aria-checked') } });
    await stepShot(page, '01-git-on-after-memory');

    // 2. Memory (series 2 of 18/12, Q5 Q6 Q12): one switch per source, its rows shown while on; no Advanced, no overseer
    //    switches, nothing under a row but 2.1.0's two consents. gbrain on with no address shows its empty address, turns off.
    await toMemory(page);
    const memory = page.locator('#settings-block-memory');
    const gbrainOn = page.getByRole('switch', { name: 'gbrain on', exact: true });
    const gbrainAddress = page.getByRole('textbox', { name: 'gbrain address', exact: true });
    await expect(gbrainOn).toHaveAttribute('aria-checked', 'true', { timeout: 15_000 });
    await expect(gbrainAddress).toHaveValue('');
    // A step to take reads in the row, not in a tooltip alone.
    await expect(memory.locator('[data-memory-state="gbrain"]')).toHaveText('No address');
    await expect(gbrainOn).toBeEnabled();
    await expect(memory.locator('[data-memory-advanced]')).toHaveCount(0);
    await expect(memory.getByText('Advanced', { exact: true })).toHaveCount(0);
    await expect(memory.getByRole('switch', { name: /Nudge|Restart/ })).toHaveCount(0);
    await expect(memory.getByRole('button', { name: /^(Check|Set up|Read again)$/ })).toHaveCount(0);
    await expect(memory.locator('[data-settings-hint]')).toHaveText(['Sent as a bearer token to gbrain\'s MCP server.']);
    await stepShot(page, '02-gbrain-on-no-address');
    await gbrainOn.click();
    await expect.poll(() => readJson(s.appSettings).memoryGbrainEnabled, { timeout: 15_000 }).toBe(false);
    await expect(gbrainAddress).toHaveCount(0);
    await expect(page.getByRole('switch', { name: 'gbrain on', exact: true, checked: true })).toHaveCount(0);
    await expect(memory.locator('[data-settings-hint]')).toHaveCount(0);
    // Honcho on writes an address with it (its field left with Advanced), and shows its key with its consent only.
    const honchoOn = page.getByRole('switch', { name: 'Honcho on', exact: true });
    await honchoOn.click();
    await expect.poll(() => readJson(s.appSettings).memoryHonchoEnabled, { timeout: 15_000 }).toBe(true);
    expect(readJson(s.appSettings).memoryHonchoMcpUrl).toBe('https://mcp.honcho.dev');
    await expect(memory.locator('[data-memory-state="honcho"]')).toHaveText('No key');
    await expect(memory.locator('[data-settings-hint]')).toHaveText(['Sent to Honcho\'s MCP server.']);
    await expect(page.getByRole('textbox', { name: 'Honcho workspace', exact: true })).toBeVisible();
    await stepShot(page, '03a-honcho-on');
    await honchoOn.click();
    await expect.poll(() => readJson(s.appSettings).memoryHonchoEnabled, { timeout: 15_000 }).toBe(false);
    keep({ memory: { gbrain: readJson(s.appSettings).memoryGbrainEnabled, honcho: readJson(s.appSettings).memoryHonchoEnabled, honchoUrl: readJson(s.appSettings).memoryHonchoMcpUrl } });
    await stepShot(page, '03-gbrain-off');

    // 3. Git, a write that fails: its row says so, with Retry; Retry once the folder can be written writes it.
    await page_(page, 'agents').click();
    await expect(coAuthor).toHaveAttribute('aria-checked', 'true', { timeout: 15_000 });
    const beforeFail = readJson(s.claudeSettings);
    // The file is changed through a write beside it and a rename, never in place: a folder that cannot be written
    // makes the write fail as a full disk or another owner would.
    fs.chmodSync(s.claudeDir, 0o555);
    try {
      await coAuthor.click();
      // Series 2: nothing under the row; Not saved reads in the row, at the right, with Retry.
      const notSaved = git.locator('[data-settings-error]');
      await expect(notSaved).toHaveText('Not saved', { timeout: 15_000 });
      await expect(git.locator('[data-settings-hint]')).toHaveCount(0);
      const retry = git.getByRole('button', { name: 'Retry', exact: true });
      await expect(retry).toBeVisible();
      expect(readJson(s.claudeSettings).includeCoAuthoredBy, 'nothing written').toBe(true);
      keep({ failed: { reason: await notSaved.getAttribute('title'), switch: await coAuthor.getAttribute('aria-checked') } });
      await stepShot(page, '04-git-not-saved');
    } finally {
      fs.chmodSync(s.claudeDir, 0o755);
    }
    await git.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect.poll(() => readJson(s.claudeSettings).includeCoAuthoredBy, { timeout: 15_000 }).toBe(false);
    await expect(git.locator('[data-settings-error]')).toHaveCount(0);
    await expect(git.getByRole('button', { name: 'Retry', exact: true })).toHaveCount(0);
    await expect(coAuthor).toHaveAttribute('aria-checked', 'false');
    await expect(trailer).toHaveCount(0);
    expect(readJson(s.claudeSettings)).toEqual({ ...beforeFail, includeCoAuthoredBy: false });
    keep({ retried: readJson(s.claudeSettings) });
    await stepShot(page, '05-git-retried');

    keep({ pageErrors: errors });
    expect(errors, errors.join('\n')).toEqual([]);
  } finally {
    try { fs.chmodSync(s.claudeDir, 0o755); } catch { /* gone */ }
    await app?.close().catch(() => { /* gone */ });
    await removeHome(s.home);
  }
});
