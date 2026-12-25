import { test, expect, _electron as electron, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { LATEST_RELEASE, WHATS_NEW_STORAGE_KEY } from '@/data/changelog';
import { answerNewPrograms, launchSandboxed, listenForErrors, newProgramsAsked, markWhatsNewSeen, recordValues, stepShot, removeHome } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * c6 (Settings redesign of 18/12, Tars-Design-2): Settings > Extensions, one page of two tabs, frames 6.02 to 6.08 of
 * design/settings-1812/c6-extensions.pen. A bench spec, kept outside the repository (e2e/ is QA's): QA may adopt it.
 *
 * The real app on a sandbox HOME whose ~/.claude/mcp.json holds one server of the user's, design-files. Asserted:
 * 1. `?section=skills` opens Extensions on Skills & plugins: its header's one action is Browse and install, and one
 *    block, Installed (one skill seeded in ~/.agents/skills, which Codex reads), no Sources, no Check now (the owner's
 *    Q11 of 18/12: a summary); the tab's count is the sum of the block's rows (the Design Reviewer's 1 on #958).
 * 2. The Tool servers tab lists design-files under « Claude Code », and never one of Tars's own servers.
 * 3. Add a tool server: Add the tool server waits while the name is empty; once filled (name, program, two arguments,
 *    one key), it writes the server to ~/.claude/mcp.json, and the list shows it.
 * 4. Edit, renamed with Save: the file holds the new name and not the old one, and the key's saved value (the form
 *    shows it masked since #970; renamedFrom names the server it was).
 * 5. Remove asks in a dialog with Cancel and no line under its title; Remove takes it out of the file and the list.
 * 6. One label per row, no line under it (the owner's rule of 18/12, series 2): no [data-settings-hint] on the page at
 *    any step.
 * 7. No page error or console error the whole time.
 * Red on c6's series 1 head (df1bc5b0d1): its rows carry a line under the label (6), and Sources is drawn (1). Red
 * on 7af3815215, before the Design Reviewer's fixes: the tab counts Claude Code's skills alone (1). Red without the
 * renamedFrom line: the rename is refused, the masked key unknown, Save tries again in vain (4).
 * The artefact: values.json (the file after each step, what the page showed), the screenshots.
 */

const SPLASH = 'div.fixed.inset-0.z-\\[200\\]';

function seed() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-c6-extensions-'));
  fs.mkdirSync(path.join(home, '.tars'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(home, '.agents', 'skills', 'pdf-writer'), { recursive: true });
  fs.writeFileSync(path.join(home, '.agents', 'skills', 'pdf-writer', 'SKILL.md'), '---\nname: pdf-writer\ndescription: Make PDF files\n---\n');
  fs.writeFileSync(path.join(home, '.tars', 'agents.json'), '[]');
  fs.writeFileSync(path.join(home, '.tars', 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9' }));
  const mcp = path.join(home, '.claude', 'mcp.json');
  fs.writeFileSync(mcp, JSON.stringify({ mcpServers: { 'design-files': { command: 'node', args: ['/opt/design-files/server.js'] } } }, null, 2));
  const servers = () => (JSON.parse(fs.readFileSync(mcp, 'utf8')).mcpServers ?? {}) as Record<string, { command: string; args?: string[]; env?: Record<string, string> }>;
  return { home, servers };
}

const head = (page: Page) => page.locator('h1').first();
const hints = (page: Page) => page.locator('[data-extensions-tab] [data-settings-hint]');
const row = (page: Page, label: string) => page.locator('[data-settings-row]').filter({ has: page.getByText(label, { exact: true }) });

test('settings extensions: two tabs, and a tool server added, renamed and removed through the page', async () => {
  test.setTimeout(240_000);
  const s = seed();
  const app = await launchSandboxed(electron, s.home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31561), DOROTHY_E2E: '1' },
  });
  const values: Record<string, unknown> = {};
  const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };
  const errors: string[] = [];
  try {
    const page = await app.firstWindow();
    listenForErrors(page, errors);
    await markWhatsNewSeen(page, WHATS_NEW_STORAGE_KEY, String(LATEST_RELEASE.id));
    await page.setViewportSize({ width: 1440, height: 900 });

    // 1. Skills & plugins.
    await page.goto(`${DEV_URL}/settings?section=skills`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByTestId('settings-nav')).toBeVisible({ timeout: 60_000 });
    await expect(page.locator(SPLASH)).toHaveCount(0, { timeout: 15_000 });
    await expect(head(page)).toHaveText('Extensions', { timeout: 30_000 });
    await expect(page.getByRole('tab', { name: /Skills & plugins/ })).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByRole('button', { name: 'Browse and install' })).toBeVisible();
    const installed = page.locator('[data-settings-block="skills"]');
    await expect(installed).toContainText('Codex', { timeout: 30_000 });
    // The tab's count is the sum of the rows' counts: one list, read once.
    const rowCounts = (await installed.locator('[data-settings-row]').allInnerTexts()).map(t => Number(/(\d+) skills?/.exec(t)?.[1] ?? NaN));
    const tabCount = Number((await page.getByRole('tab', { name: /Skills & plugins/ }).innerText()).replace(/\D+/g, ''));
    keep({ rowCounts, tabCount });
    expect(rowCounts.every(n => n > 0), 'each row says its count').toBe(true);
    expect(tabCount, 'the tab counts what the rows count').toBe(rowCounts.reduce((a, b) => a + b, 0));
    // A summary: one block, no sources, no check, never an API provider such as OpenRouter (head 042dfcf4e6 listed 22).
    await expect(page.locator('[data-settings-block]')).toHaveCount(1);
    await expect(page.getByRole('button', { name: /Check now/ })).toHaveCount(0);
    await expect(installed).not.toContainText('OpenRouter');
    await expect(hints(page)).toHaveCount(0);
    keep({ skillsBlocks: await page.locator('[data-settings-block]').evaluateAll(b => b.map(e => e.getAttribute('data-settings-block'))) });
    await stepShot(page, '01-skills-and-plugins');
    keep({ skillsTab: await page.locator('[data-extensions-tab]').innerText() });

    // 2. Tool servers.
    await page.getByRole('tab', { name: /Tool servers/ }).click();
    await expect(row(page, 'design-files')).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('[data-settings-block="mcp"] h2')).toHaveText('Claude Code');
    await expect(hints(page)).toHaveCount(0);
    const listed = await page.locator('[data-settings-block="mcp"] [data-settings-row]').allInnerTexts();
    keep({ listedBefore: listed, fileBefore: Object.keys(s.servers()) });
    expect(listed.length, 'only the user\'s own server, none of Tars\'s').toBe(1);
    await stepShot(page, '02-tool-servers');

    // 3. Add one: a new program, so Tars asks (new-program-question.spec.ts), and once for the whole spec.
    await answerNewPrograms(app, ['Allow']);
    await page.getByRole('button', { name: 'Add a tool server' }).click();
    await expect(head(page)).toHaveText('Add a tool server');
    const add = page.getByRole('button', { name: 'Add the tool server' });
    await expect(add).toBeDisabled();
    await page.getByLabel('Name', { exact: true }).fill('google-workspace');
    await page.getByLabel('Program', { exact: true }).fill('npx');
    await expect(add, 'a name Tars uses is refused').toBeDisabled();
    await page.getByLabel('Name', { exact: true }).fill('calendar');
    await page.getByLabel('Program', { exact: true }).fill('npx');
    await page.getByRole('button', { name: 'Add an argument' }).click();
    await page.getByRole('button', { name: 'Add an argument' }).click();
    await page.getByLabel('Argument 1', { exact: true }).fill('-y');
    await page.getByLabel('Argument 2', { exact: true }).fill('@acme/calendar-mcp');
    await page.getByRole('button', { name: 'Add a key' }).click();
    await page.getByLabel('Key 1 name', { exact: true }).fill('CALENDAR_TOKEN');
    await page.getByLabel('Key 1 value', { exact: true }).fill('e2e-calendar-value');
    await stepShot(page, '03-add-a-tool-server');
    await expect(add).toBeEnabled();
    await add.click();
    await expect(row(page, 'calendar')).toBeVisible({ timeout: 30_000 });
    await expect(hints(page)).toHaveCount(0);
    expect(s.servers().calendar).toMatchObject({ command: 'npx', args: ['-y', '@acme/calendar-mcp'], env: { CALENDAR_TOKEN: 'e2e-calendar-value' } });
    keep({ fileAfterAdd: s.servers() });
    await stepShot(page, '04-added');

    // 4. Edit, renamed.
    await row(page, 'calendar').getByRole('button', { name: 'Edit' }).click();
    await expect(head(page)).toHaveText('calendar');
    await page.getByLabel('Name', { exact: true }).fill('team-calendar');
    // A save that fails says one word before Cancel, its reason in the tooltip; Save then tries again (frame 6.13).
    const claudeDir = path.join(s.home, '.claude');
    fs.chmodSync(path.join(claudeDir, 'mcp.json'), 0o444);
    fs.chmodSync(claudeDir, 0o555);
    try {
      await page.getByRole('button', { name: 'Save', exact: true }).click();
      const failed = page.locator('[data-tool-server-error]');
      await expect(failed).toHaveText('Not saved', { timeout: 30_000 });
      // The reason in the tooltip is main's, the system's refusal to write Claude Code's file (the Audit's NIT 2 on #954).
      expect(await failed.getAttribute('title'), 'the reason, in the tooltip').toMatch(/permission denied/i);
      keep({ notSaved: { word: await failed.innerText(), reason: await failed.getAttribute('title') } });
      await stepShot(page, '04b-not-saved');
    } finally {
      fs.chmodSync(claudeDir, 0o755);
      fs.chmodSync(path.join(claudeDir, 'mcp.json'), 0o644);
    }
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(row(page, 'team-calendar')).toBeVisible({ timeout: 30_000 });
    expect(Object.keys(s.servers())).toContain('team-calendar');
    expect(Object.keys(s.servers())).not.toContain('calendar');
    // The form showed the key masked (#970): renamed, it keeps the value saved under the old name (renamedFrom).
    expect(s.servers()['team-calendar']).toMatchObject({ env: { CALENDAR_TOKEN: 'e2e-calendar-value' } });
    keep({ fileAfterRename: Object.keys(s.servers()) });
    expect(await newProgramsAsked(app), 'the rename asked again').toHaveLength(1);

    // 5. Remove, through the dialog.
    await row(page, 'team-calendar').getByRole('button', { name: 'Edit' }).click();
    // The form's footer: the arguments and keys have their own Remove each.
    await page.locator('[data-tool-server-form] > div.border-t').getByRole('button', { name: 'Remove', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText('Remove team-calendar?');
    await expect(dialog, 'no line under the title').not.toContainText('npx');
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeVisible();
    await stepShot(page, '05-remove-asks');
    await dialog.getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(row(page, 'team-calendar')).toHaveCount(0, { timeout: 30_000 });
    await expect(row(page, 'design-files')).toBeVisible();
    expect(Object.keys(s.servers())).not.toContain('team-calendar');
    keep({ fileAfterRemove: Object.keys(s.servers()) });
    await stepShot(page, '06-removed');

    // 6. The three ways in (the Audit's B1 at 9874079d46): a link, the search, the sidebar.
    const toolsTab = page.getByRole('tab', { name: /Tool servers/ });
    const skillsTab = page.getByRole('tab', { name: /Skills & plugins/ });
    await page.getByTestId('settings-nav').locator('[data-settings-page="general"]').click();
    await expect(head(page)).not.toHaveText('Extensions', { timeout: 10_000 });
    await page.getByTestId('settings-nav').locator('[data-settings-page="extensions"]').click();
    await expect(skillsTab).toHaveAttribute('aria-selected', 'true', { timeout: 10_000 });
    await page.getByLabel('Search settings').fill('Tool servers');
    await page.locator('[data-settings-search-results] button', { hasText: 'Tool servers' }).first().click();
    await expect(toolsTab).toHaveAttribute('aria-selected', 'true', { timeout: 10_000 });
    await expect(row(page, 'design-files')).toBeVisible();
    await page.getByTestId('settings-nav').locator('[data-settings-page="general"]').click();
    await page.goto(`${DEV_URL}/settings?section=mcp`, { waitUntil: 'domcontentloaded' });
    await expect(toolsTab).toHaveAttribute('aria-selected', 'true', { timeout: 30_000 });
    await expect(row(page, 'design-files')).toBeVisible({ timeout: 30_000 });
    keep({ waysIn: 'sidebar: Skills & plugins; search « Tool servers »: Tool servers; ?section=mcp: Tool servers' });
    await stepShot(page, '07-section-mcp');

    await expect(hints(page)).toHaveCount(0);

    // 7. Nothing went wrong in the page.
    keep({ errors });
    expect(errors).toEqual([]);
  } finally {
    await app.close();
    await removeHome(s.home);
  }
});
