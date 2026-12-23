import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, listenForErrors, recordValues, removeHome, seedSandbox, splashGone, stepShot } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';
import { SETTINGS_BLOCK_PAGE } from './settings-pages.mjs';

/**
 * Settings in seven tabs, with a search at their right (3.0.0, the owner's answer of 23 December; frames 15.159 to
 * 15.162, 15.185, 15.192 and 15.193 of design/b/settings.pen).
 *
 * How it fails, written before the run:
 * 1. A tab is missing, out of order, or there is an eighth; the tab one is on is not said, or two are; the page's title
 *    changes with the tab.
 * 2. The search is not at the right of the seven tabs, on their line, at 1440 and 2560 wide.
 * 3. A setting of 2.1.0 is lost: the link to its block opens no tab, the wrong one, or does not bring it into sight.
 *    Error reports is the one left out, on purpose: no row for who never turned them on.
 * 4. A page of 2.1.0 whose name is no tab any more (Connected apps) opens on General from an old link.
 * 5. The search opens the wrong tab, keeps its results once one is picked, or finds nothing and says nothing.
 * 6. Whoever sends error reports finds no switch to stop, or it goes the moment it is turned off.
 * 7. Hermes's page does not open its connections, counted, on a page of their own that leads back to it, then to Agents.
 * 8. Anything uncaught on the page.
 * 9. At 200 % (600 wide) the search is not on the title's line, at its right, or it covers the tabs, which are not on
 *    one line; the sidebar's button is not on that line. At any other width the search leaves the tabs' line.
 * 10. « Your answers » is not the last row of « When an agent asks », it takes a click while its page does not exist,
 *    or the five rows are not of one height.
 * 11. The list of agents leaves out NVIDIA NIM or Nous Portal, says one has a key while OpenRouter has none, or offers a
 *    program Tars cannot run (Cursor, GitHub Copilot, Devin, Mistral Vibe).
 * 12. A row of General, Chats, Notifications or Integrations is lower than 68, its name is not at 16, or it still lies in a
 *    card; its name is under its control, or out of the page, at any width.
 * 13. Extensions with no tool server counts none, says so in other words than « No tool server yet. », or not where its
 *    first row would be; its tabs are not one of three chosen.
 * 14. Remote access is blank, or offers to link a machine or pair a device, which nothing does yet.
 * 15. A program's page still lies in cards; Claude Code's leaves out one of Defaults, Always allowed, Never allowed and
 *    Git, or the Agents tab still shows one of the last three; Codex's shows them, or has other rows than its key and its
 *    program's location; a rule is not 52 high.
 *
 * Red on the column of nine pages (5ce0f7a22e: the first step finds eight entries, General first and AI providers
 * third, and no search at their right). 9, 10 and 11 are red on ecec2fb00a: its search is under the tabs
 * when narrow, it has no « Your answers » and no NVIDIA NIM. 12 is red on 112cbb6d29, whose rows are 52 in cards.
 * 13 is red on a2311fd6c9: « No tool servers yet », in the middle. 14 is red on 4c77e6bbf3, blank.
 * 15 is red on a4a00c0f7a, whose rules and Git are under the list of agents.
 * The artefact: values.json (the tabs, their boxes and where each link landed), the screenshots and the trace.
 * Reproduce: npx playwright test e2e/settings-tabs.spec.ts
 */

const TABS = ['General', 'Chats', 'Notifications', 'Agents', 'Integrations', 'Extensions', 'Remote access'];
// Claude accounts is not offered on a Windows build (src/lib/claude-accounts-offered.ts).
// Dictation is offered once the engine has it: its own spec, dictation-settings.spec.ts, stands in for the engine.
const NOT_OFFERED = new Set(['privacy', 'dictation', ...(process.platform === 'win32' ? ['claude-accounts'] : [])]);

const tabs = (page: Page) => page.getByTestId('settings-nav').locator('[data-settings-page]');
const open = (page: Page) => page.getByTestId('settings-nav').locator('[aria-current="page"]');
const search = (page: Page) => page.getByLabel('Search settings');
const results = (page: Page) => page.locator('[data-settings-search-results]');

async function launch(home: string, port: string, errors: string[]): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: port, DOROTHY_E2E: '1' },
  });
  const page = await app.firstWindow();
  listenForErrors(page, errors);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${DEV_URL}/settings`, { waitUntil: 'domcontentloaded' });
  await splashGone(page);
  return { app, page };
}

test('settings: seven tabs, a search at their right, and every setting of 2.1.0 still reached', async () => {
  test.setTimeout(300_000);
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-settings-tabs-')));
  seedSandbox(home);
  const values: Record<string, unknown> = {};
  const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };
  const errors: string[] = [];
  let app: ElectronApplication | undefined;
  try {
    const started = await launch(home, apiPort(31751), errors);
    app = started.app;
    const { page } = started;

    // 1.
    await expect(tabs(page)).toHaveText(TABS, { timeout: 60_000 });
    for (const label of TABS) {
      await tabs(page).filter({ hasText: label }).click();
      await expect(open(page), `${label} is the one open`).toHaveText([label]);
      await expect(page.locator('h1').first()).toHaveText('Settings');
    }

    // 2.
    const boxes: Record<string, unknown> = {};
    for (const width of [1440, 2560]) {
      await page.setViewportSize({ width, height: 900 });
      const field = (await search(page).boundingBox())!;
      const last = (await tabs(page).last().boundingBox())!;
      const first = (await tabs(page).first().boundingBox())!;
      boxes[width] = { first, last, field };
      expect(field.x, `at ${width}, the search is right of the last tab`).toBeGreaterThan(last.x + last.width);
      expect(Math.abs((field.y + field.height / 2) - (last.y + last.height / 2)), `at ${width}, on the tabs' line`).toBeLessThanOrEqual(1);
      expect(Math.abs(first.y - last.y), `at ${width}, the tabs are on one line`).toBeLessThanOrEqual(1);
      await stepShot(page, `01-tabs-${width}`);
    }
    // 9. 1200 is the narrowest window; 1000, 833 and 694 are that window zoomed in, 600 is 200 %.
    const middle = (box: { y: number; height: number }) => box.y + box.height / 2;
    for (const width of [1200, 1000, 833, 694, 600]) {
      await page.setViewportSize({ width, height: 600 });
      const title = (await page.locator('h1').first().boundingBox())!;
      const field = (await search(page).boundingBox())!;
      const first = (await tabs(page).first().boundingBox())!;
      const last = (await tabs(page).last().boundingBox())!;
      boxes[width] = { title, first, last, field };
      expect(Math.abs(first.y - last.y), `at ${width}, the tabs are on one line`).toBeLessThanOrEqual(1);
      expect(last.x + last.width, `at ${width}, the last tab is whole`).toBeLessThanOrEqual(width);
      if (width === 600) {
        const menu = (await page.getByRole('button', { name: 'Open the sidebar' }).boundingBox())!;
        expect(Math.abs(middle(field) - middle(title)), 'at 200 %, the search is on the title line').toBeLessThanOrEqual(2);
        expect(Math.abs(middle(menu) - middle(title)), 'at 200 %, so is the sidebar button').toBeLessThanOrEqual(2);
        expect(menu.x + menu.width, 'at 200 %, the button is before the title').toBeLessThan(title.x);
        expect(field.x, 'at 200 %, the search is after the title').toBeGreaterThan(title.x + title.width);
        expect(field.y + field.height, 'at 200 %, the search is above the tabs').toBeLessThanOrEqual(first.y);
      } else {
        expect(field.x, `at ${width}, the search is right of the last tab`).toBeGreaterThan(last.x + last.width);
        expect(Math.abs(middle(field) - middle(last)), `at ${width}, on the tabs' line`).toBeLessThanOrEqual(1);
      }
      await stepShot(page, `01-tabs-${width}`);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    keep({ tabs: await tabs(page).allTextContents(), boxes });

    // 3, 4. Soft: the run says every link that is broken, not the first alone.
    const landed: Record<string, string> = {};
    const links = Object.entries(SETTINGS_BLOCK_PAGE as Record<string, string>).filter(([block]) => !NOT_OFFERED.has(block));
    for (const [link, block, owner] of [...links.map(([b, o]) => [b, b, o]), ['connected-apps', 'hermes', 'agents']]) {
      await page.goto(`${DEV_URL}/settings?section=${link}`, { waitUntil: 'domcontentloaded' });
      await splashGone(page);
      await expect.soft(page.locator('[data-settings-page-body]'), `?section=${link} opens its tab`).toHaveAttribute('data-settings-page-body', owner, { timeout: 15_000 });
      // The Agents list and the Extensions' tabs are drawn with no block of their own around them.
      const target = block === 'ai-providers' ? page.locator('[data-provider-page="list"]')
        : page.locator(`#settings-block-${block}, [data-settings-block="${block}"]`).first();
      await expect.soft(target, `?section=${link} brings its block into sight`).toBeInViewport({ timeout: 15_000 });
      landed[link] = (await open(page).allTextContents()).join(' + ');
    }
    keep({ landed });

    // 3. Error reports: no row for who never turned them on.
    await tabs(page).filter({ hasText: 'General' }).click();
    await expect(page.locator('#settings-block-general')).toBeVisible();
    await expect(page.getByText('Send error reports', { exact: true })).toHaveCount(0);

    // 5.
    await search(page).fill('text size');
    await expect(results(page).getByRole('button')).toHaveCount(1);
    await stepShot(page, '02-search-text-size');
    await search(page).press('Enter');
    await expect(open(page)).toHaveText('Chats');
    await expect(results(page)).toHaveCount(0);
    await expect(search(page)).toHaveValue('');
    await expect(page.locator('#settings-block-text-size')).toBeInViewport();
    await search(page).fill('zzzz');
    await expect(results(page).getByText('Nothing found', { exact: true })).toBeVisible();
    await stepShot(page, '03-search-nothing');
    await search(page).press('Escape');
    await expect(search(page)).toHaveValue('');
    await expect(open(page)).toHaveText('Chats');

    // 12.
    const drawn: Record<string, unknown> = {};
    for (const width of [1440, 600]) {
      await page.setViewportSize({ width, height: 900 });
      for (const label of ['General', 'Chats', 'Notifications', 'Integrations']) {
        await tabs(page).filter({ hasText: label }).click();
        const rows = page.locator('[data-settings-page-body] [data-settings-row]');
        await expect(rows.first()).toBeVisible({ timeout: 15_000 });
        const seen = await rows.evaluateAll(all => all.map(row => {
          const box = row.getBoundingClientRect();
          const name = row.querySelector('[data-settings-label]')!;
          const control = row.children[1]?.getBoundingClientRect();
          return {
            name: name.textContent, height: Math.round(box.height), size: getComputedStyle(name).fontSize,
            carded: getComputedStyle(row.parentElement!).borderLeftWidth !== '0px',
            clear: !control || (name.getBoundingClientRect().right <= control.left + 1 && control.right <= box.right + 1),
          };
        }));
        drawn[`${label} at ${width}`] = seen;
        for (const row of seen) {
          expect.soft(row.height, `${label} at ${width}: « ${row.name} » is 68 at least`).toBeGreaterThanOrEqual(68);
          expect.soft(row, `${label} at ${width}: « ${row.name} »`).toMatchObject({ size: '16px', carded: false, clear: true });
        }
        await stepShot(page, `04-rows-${label.toLowerCase()}-${width}`);
      }
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    keep({ drawn });

    // 13. The sandbox has no tool server of its own.
    await tabs(page).filter({ hasText: 'Extensions' }).click();
    const tools = page.getByRole('tab', { name: /Tool servers/ });
    await tools.click();
    await expect(page.getByRole('tab', { selected: true })).toHaveText(/^Tool servers\s*0$/, { timeout: 15_000 });
    const none = page.locator('[data-settings-block="mcp"] [data-settings-empty] p');
    await expect(none).toHaveText('No tool server yet.');
    const heading = (await page.locator('[data-settings-block="mcp"] h2').boundingBox())!;
    const line = (await none.boundingBox())!;
    keep({ noServer: { heading, line } });
    expect(Math.abs(line.x - heading.x), 'at the left, under its title').toBeLessThanOrEqual(1);
    expect(line.y - (heading.y + heading.height), 'where the first row would be').toBeLessThanOrEqual(12);
    await stepShot(page, '04-no-tool-server');

    // 14.
    await tabs(page).filter({ hasText: 'Remote access' }).click();
    await expect(page.locator('[data-remote-access="machines"]')).toContainText('No machine linked yet.');
    await expect(page.locator('[data-remote-access="devices"]')).toContainText('No device paired yet.');
    await expect(page.locator('[data-settings-page-body]').getByRole('button')).toHaveCount(0);
    await stepShot(page, '04-remote-access');

    // 7.
    await tabs(page).filter({ hasText: 'Agents' }).click();
    await page.locator('[data-provider-row="hermes"]').click();
    await expect(page.locator('#settings-block-hermes')).toBeVisible();
    await expect(page.locator('#settings-block-hermes-gateways')).toHaveCount(0);
    const hermesRows = page.locator('#settings-block-hermes [data-settings-label]');
    await expect(hermesRows, 'where it runs, then its state').toHaveText(['Where Hermes runs', 'Port', 'Status']);
    const connections = page.locator('[data-provider-row="hermes-gateways"]');
    await expect(connections).toHaveText('Hermes connections1');
    await stepShot(page, '04-hermes');
    await connections.click();
    await expect(page.locator('#settings-block-hermes-gateways').getByRole('region', { name: 'Hermes', exact: true })).toBeVisible();
    await expect(page.locator('#settings-block-hermes')).toHaveCount(0);
    await stepShot(page, '04-hermes-connections');
    await page.getByRole('button', { name: 'Back to Hermes', exact: true }).click();
    await expect(page.locator('#settings-block-hermes')).toBeVisible();
    await page.getByRole('button', { name: 'Back to Agents', exact: true }).click();
    await expect(page.locator('[data-provider-page="list"]')).toBeVisible();
    await stepShot(page, '05-agents');

    // 15.
    const titles = (id: string) => page.locator(`[data-provider-page="${id}"] h2`).allTextContents();
    expect(await titles('list'), 'the rules and Git left the list').not.toEqual(expect.arrayContaining(['Always allowed']));
    for (const gone of ['permissions-allow', 'permissions-deny', 'git']) await expect(page.locator(`#settings-block-${gone}`)).toHaveCount(0);
    await page.locator('[data-provider-row="claude"]').click();
    const claude = page.locator('[data-provider-page="claude"]');
    await expect(claude).toBeVisible();
    const accounts = process.platform === 'win32' ? [] : ['Accounts'];
    await expect.poll(() => titles('claude')).toEqual(['Defaults', ...accounts, 'Git', 'Always allowed', 'Never allowed']);
    await expect(claude.getByText('Program location', { exact: true })).toBeVisible();
    await expect(claude.getByRole('switch', { name: 'Add Claude as co-author', exact: true })).toHaveCount(1);
    const rules = await claude.locator('[data-settings-block="permissions-allow"] [data-settings-row]').evaluateAll(rows => rows.map(r => Math.round(r.getBoundingClientRect().height)));
    expect(new Set(rules), 'each rule, or none, is 52 high').toEqual(new Set([52]));
    const cards = await claude.locator('.bg-card').evaluateAll(all => all.filter(e => !e.hasAttribute('data-commit-preview')).length);
    expect(cards, 'no card but the commit').toBe(0);
    await stepShot(page, '05-claude-code');
    await claude.locator('#settings-block-git').scrollIntoViewIfNeeded();
    await stepShot(page, '05-claude-code-git');
    keep({ claudeTitles: await titles('claude'), rules });
    await page.getByRole('button', { name: 'Back to Agents', exact: true }).click();
    const folded = page.locator('[data-provider-row="not-installed"]');
    await expect(page.locator('[data-provider-group="Coding agents"]')).not.toContainText('checking', { timeout: 30_000 });
    if (await folded.count() && (await folded.getAttribute('aria-expanded')) !== 'true') await folded.click();
    await page.locator('[data-provider-row="codex"]').click();
    const codex = page.locator('[data-provider-page="codex"]');
    await expect(codex.locator('[data-settings-label]')).toHaveText(['API key', 'Program location']);
    expect(await titles('codex')).toEqual([]);
    await stepShot(page, '05-codex');
    await page.getByRole('button', { name: 'Back to Agents', exact: true }).click();

    // 10.
    const asks = page.locator('[data-settings-block="permissions-supervisor"] [data-settings-row]');
    await expect(asks.last().locator('[data-settings-label]')).toHaveText('Your answers');
    await expect(asks.last().getByRole('button')).toHaveCount(0);
    const heights = await page.locator('[data-settings-block="permissions"] [data-settings-row]').evaluateAll(rows => rows.map(r => Math.round(r.getBoundingClientRect().height)));
    keep({ heights });
    expect(heights, 'five rows of 68').toEqual([68, 68, 68, 68, 68]);
    await asks.last().scrollIntoViewIfNeeded();
    await stepShot(page, '05-your-answers');

    // 11.
    const list = page.locator('[data-provider-page="list"]');
    const noKey = list.locator('[data-provider-row="no-key"]');
    if (await noKey.getAttribute('aria-expanded') === 'false') await noKey.click();
    for (const id of ['nvidia', 'nous-portal']) await expect(list.locator(`[data-provider-row="${id}"]`)).toContainText('no key');
    const listed = await list.innerText();
    keep({ listed });
    for (const name of ['Cursor', 'GitHub Copilot', 'Devin', 'Mistral Vibe']) expect(listed, `${name} is not offered yet`).not.toContain(name);
    await list.locator('[data-provider-row="nvidia"]').click();
    await expect(page.locator('[data-provider-page="openrouter"]')).toBeVisible();

    keep({ errors });
    expect(errors, errors.join('\n')).toEqual([]);
  } finally {
    await app?.close();
    await removeHome(home);
  }
});

test('settings: whoever sends error reports still has the switch that stops them', async () => {
  test.skip(process.platform === 'win32', 'a Windows build sends none (error-report-windows-off.test.ts)');
  test.setTimeout(180_000);
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-settings-reports-')));
  seedSandbox(home);
  const file = path.join(home, '.tars', 'app-settings.json');
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...read(), errorReportsEnabled: true }, null, 2));
  const errors: string[] = [];
  let app: ElectronApplication | undefined;
  try {
    const started = await launch(home, apiPort(31752), errors);
    app = started.app;
    const { page } = started;
    // 6.
    const reports = page.getByRole('switch', { name: 'Send error reports', exact: true });
    await expect(reports).toHaveAttribute('aria-checked', 'true', { timeout: 60_000 });
    await reports.click();
    await expect.poll(() => read().errorReportsEnabled, { timeout: 15_000 }).toBe(false);
    await expect(reports, 'still there once off').toHaveAttribute('aria-checked', 'false');
    await stepShot(page, '06-error-reports-off');
    recordValues({ errorReportsEnabled: read().errorReportsEnabled, errors });
    expect(errors, errors.join('\n')).toEqual([]);
  } finally {
    await app?.close();
    await removeHome(home);
  }
});
