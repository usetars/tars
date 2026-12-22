import { test, expect, _electron as electron } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, recordValues, removeHome, stepShot } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * Settings > Providers, one panel per CLI (2.0.4, the maintainer's request of 18/10; frame `Providers · one panel per
 * CLI · Codex`, design PR #457), on PR 459's key per CLI (cliKeys.list and cliKeys.set).
 *
 * The real app on a sandbox HOME. Asserted, once with the classic shell and once with the new interface:
 * 1. the page lists the CLIs from the one list every page reads: those a new agent may run, Grok CLI among them (it was
 *    missing from Providers); never Gemini CLI, which takes no new agent since 2.1.0 (gemini-not-offered.spec.ts), and
 *    never the id `qwen-code` for Qwen Code;
 * 2. Codex's panel has an API key row: with no key it asks for one; a key pasted and set is saved for Codex
 *    (cliKeys.list says it is set) and never shown back, in the page or its fields;
 * 3. clear asks once, then the key is gone (cliKeys.list says so);
 * 4. each CLI's panel says where its program is (Program location), Grok CLI's and Antigravity CLI's included;
 * 5. Claude Code's panel has no key field: an Anthropic key an earlier version saved in app-settings.json (nothing in
 *    the main process reads it) is never shown back, in the page or its fields.
 * Red on 24469620 (PR 459's head): Providers has a row per CLI and a panel for Claude Code only, no key for Codex.
 * Point 5 red on b775aed2 (#460 with main merged): Claude Code's API key row puts the saved key in its field.
 *
 * Series 2 (#961, frames 2.18 to 2.24; QA's port of 18/12): AI providers is a list in three groups, "Coding agents"
 * first, each row opening its provider's page ([data-provider-page]), a CLI not found folded under "N not installed".
 * Gone with it, and so out of this spec: the three CLIs "to come" and each CLI's command under its name (the list
 * shows the name and the version), the Sign-in row of Claude Code and its "Claude accounts" button (its Accounts are
 * a group of the same page), the "No key set" words (a key field with nothing in it says it), and Settings > CLI
 * Paths as a page (each CLI's page has its Program location).
 * The artefact: values.json (the list as read, cliKeys.list before and after), the screenshots.
 */

const KEY = 'sk-e2e-CODEX-SECRET-7f3a';
const CLAUDE_KEY = 'sk-ant-e2e-CLAUDE-SECRET-41d3';
type Api = { electronAPI: { cliKeys: { list(): Promise<Array<{ id: string; hasKey: boolean; envVar: string | null }>> } } };

for (const newInterface of [false, true]) {
  test(`providers: one panel per CLI from one list, a key set and cleared and never shown back${newInterface ? ' (new interface)' : ''}`, async () => {
    test.setTimeout(180_000);
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-providers-'));
    const dir = path.join(home, '.tars');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', newInterface, anthropicApiKey: CLAUDE_KEY }));
    const values: Record<string, unknown> = { newInterface };
    const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };
    const pageErrors: string[] = [];
    const app = await launchSandboxed(electron, home, {
      env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(newInterface ? 31502 : 31501), DOROTHY_E2E: '1' },
    });
    try {
      const page = await app.firstWindow();
      page.on('pageerror', (e) => pageErrors.push(e.message));
      await page.goto(`${DEV_URL}/settings`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => !!(window as unknown as Partial<Api>).electronAPI);
      const keys = () => page.evaluate(() => (window as unknown as Api).electronAPI.cliKeys.list());
      const list = page.locator('[data-provider-page="list"]');
      /** The AI providers list, with the CLIs not found unfolded. */
      const openList = async () => {
        await page.goto(`${DEV_URL}/settings?section=ai-providers`, { waitUntil: 'domcontentloaded' });
        await expect(list).toBeVisible({ timeout: 30_000 });
        // While the CLIs' versions are read every CLI is in the group, "checking"; once read, those not found fold
        // under "N not installed" (seen on the VM, run qset2-1: grok folded away under the click).
        await expect(page.locator('[data-provider-group="Coding agents"]')).not.toContainText('checking', { timeout: 30_000 });
        const fold = page.locator('[data-provider-row="not-installed"]');
        if (await fold.count() && (await fold.getAttribute('aria-expanded')) !== 'true') await fold.click();
      };
      /** A CLI's page, from the list. */
      const openCli = async (id: string) => {
        await openList();
        await page.locator(`[data-provider-row="${id}"]`).click({ timeout: 20_000 });
        const panel = page.locator(`[data-provider-page="${id}"]`);
        await expect(panel).toBeVisible({ timeout: 10_000 });
        return panel;
      };

      // 1. One list.
      await openList();
      const agents = page.locator('[data-provider-group="Coding agents"]');
      await expect.soft(agents, 'the CLIs, in one group').toBeVisible({ timeout: 20_000 });
      const listed = (await agents.count()) ? await agents.innerText() : '';
      keep({ listed, before: await keys() });
      for (const name of ['Claude Code', 'Codex', 'Qwen Code', 'Antigravity CLI', 'Grok CLI', 'OpenCode', 'Kilo', 'Pi', 'Amp']) expect.soft(listed, `${name} is listed`).toContain(name);
      expect.soft(listed, 'Gemini CLI is not listed').not.toContain('Gemini');
      expect.soft(listed, 'never qwen-code').not.toContain('qwen-code');
      await stepShot(page, '01-providers-list');

      // 5. Claude Code: no key field, and the key saved by an earlier version never shown back.
      const claude = await openCli('claude');
      await expect.soft(claude.getByLabel('Claude Code API key'), 'Claude Code has no key field').toHaveCount(0);
      const claudeShown = await page.evaluate((key) => {
        const inText = document.body.innerText.includes(key);
        const inFields = Array.from(document.querySelectorAll('input')).some((i) => (i as HTMLInputElement).value.includes(key));
        return { inText, inFields };
      }, CLAUDE_KEY);
      keep({ claudeShown });
      expect.soft(claudeShown, "Claude Code's saved key is never shown back").toEqual({ inText: false, inFields: false });

      // 2. Codex's key: none, then set, never shown back.
      const codex = await openCli('codex');
      const field = codex.getByLabel('Codex API key');
      await expect.soft(field, 'no key yet: the field asks for one').toBeVisible({ timeout: 10_000 });
      await stepShot(page, '02-codex-no-key');
      if (await field.count()) {
        await field.fill(KEY);
        await codex.getByRole('button', { name: 'set', exact: true }).click();
      }
      await expect.soft(codex.getByText('a key is set'), 'the row says a key is set').toBeVisible({ timeout: 10_000 });
      await expect.poll(async () => (await keys()).find((k) => k.id === 'codex')?.hasKey ?? false, { timeout: 10_000 }).toBe(true);
      const shown = await page.evaluate((key) => {
        const inText = document.body.innerText.includes(key);
        const inFields = Array.from(document.querySelectorAll('input')).some((i) => (i as HTMLInputElement).value.includes(key));
        return { inText, inFields };
      }, KEY);
      keep({ afterSet: await keys(), shown });
      expect.soft(shown, 'the key is never shown back').toEqual({ inText: false, inFields: false });
      await stepShot(page, '03-codex-key-set');

      // 3. Clear asks once.
      if (await codex.count()) await codex.getByRole('button', { name: 'clear', exact: true }).first().click();
      const ask = page.getByRole('alertdialog', { name: "Clear Codex's key" });
      await expect.soft(ask, 'clear asks once').toBeVisible({ timeout: 10_000 });
      if (await ask.count()) await ask.getByRole('button', { name: 'clear', exact: true }).click();
      await expect.poll(async () => (await keys()).find((k) => k.id === 'codex')?.hasKey ?? true, { timeout: 10_000 }).toBe(false);
      await expect.soft(codex.getByLabel('Codex API key'), 'no key again: the field asks for one').toBeVisible({ timeout: 10_000 });
      keep({ afterClear: await keys() });
      await stepShot(page, '04-codex-cleared');

      // 4. Each CLI's panel says where its program is.
      for (const id of ['grok', 'antigravity']) {
        const panel = await openCli(id);
        await expect.soft(panel.locator(`[data-cli-detail="${id}"]`).getByText('Program location', { exact: true }), `${id}: Program location`).toBeVisible({ timeout: 10_000 });
      }
      await stepShot(page, '05-cli-program-location');
      keep({ pageErrors });
      expect.soft(pageErrors, 'no page error').toEqual([]);
    } finally {
      await app.close();
      removeHome(home);
    }
  });
}
