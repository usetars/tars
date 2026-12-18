import { test, expect, _electron as electron } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, recordValues, removeHome } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * Settings > Extensions > Tool servers (Custom MCP before the redesign): a server's env never reaches the window in clear (the Audit's M1 on #958, the
 * evening's rule of 18/12: no secret comes back to the window in clear). mcp:list answered each env value as the CLI's
 * file holds it, and the form put it in a PasswordInput with a "show" button.
 *
 * The ways it can fail, written before the code, each asserted below in the real app:
 * 1. The page, or anything mcp:list answers, holds the key: in the field's value, behind "show", in the DOM.
 * 2. The server opened and saved untouched loses its key: the file then holds the mask, or nothing.
 * 3. Over-correction: the form shows nothing where a value is, so the user cannot tell the key is set.
 * 4. (the Audit's P1 on #962) settings:get hands the window Claude Code's settings file whole, its env's key in clear.
 * Red on the settings branch before this fix (84fa9889b2): step 1, the field's value is the key.
 * The artefact: values.json (what the page and mcp:list held, the file before and after), end.png.
 */

const KEY = 'sk-live-e2e-0123456789abcdef';
const MASK = '\u2022'.repeat(8);

test('an mcp server\'s key is masked in the window, and a save of the untouched form keeps it', async () => {
  test.setTimeout(180_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-mcp-env-'));
  const dir = path.join(home, '.tars');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false }));
  fs.writeFileSync(path.join(dir, 'agents.json'), '[]');
  const mcpFile = path.join(home, '.claude', 'mcp.json');
  fs.mkdirSync(path.dirname(mcpFile), { recursive: true });
  fs.writeFileSync(mcpFile, JSON.stringify({ mcpServers: { docs: { command: 'node', args: ['docs.js'], env: { DOCS_API_KEY: KEY } } } }, null, 2));
  const claudeSettings = path.join(home, '.claude', 'settings.json');
  fs.writeFileSync(claudeSettings, JSON.stringify({ env: { ANTHROPIC_API_KEY: KEY } }, null, 2));
  const values: Record<string, unknown> = { home, fileBefore: JSON.parse(fs.readFileSync(mcpFile, 'utf8')) };
  const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };

  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31454), DOROTHY_E2E: '1' },
  });
  try {
    const page = await app.firstWindow();
    await page.goto(`${DEV_URL}/settings`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window as unknown as { electronAPI?: unknown }).electronAPI);

    // What mcp:list hands the window.
    const listed = await page.evaluate(() => (window as unknown as { electronAPI: { mcp: { list(p: unknown): Promise<unknown> } } }).electronAPI.mcp.list({ provider: 'claude' }));
    keep({ listed });
    expect(JSON.stringify(listed)).not.toContain(KEY);
    expect(listed).toMatchObject({ servers: [{ name: 'docs', env: { DOCS_API_KEY: MASK } }] });

    // 4. Claude Code's settings, as the Settings page reads them.
    const claudeGot = await page.evaluate(() => (window as unknown as { electronAPI: { settings: { get(): Promise<unknown> } } }).electronAPI.settings.get());
    keep({ claudeGot });
    expect(JSON.stringify(claudeGot)).not.toContain(KEY);
    expect(claudeGot).toMatchObject({ env: { ANTHROPIC_API_KEY: MASK } });

    // The form: Settings > Extensions, its Tool servers block (the redesign's name for Custom MCP), by the page's own
    // deep link, then the server opened.
    await page.goto(`${DEV_URL}/settings?section=mcp`, { waitUntil: 'domcontentloaded' });
    // Chapter c6's form (#958): Edit, each key's value named « Key N value », Save, and the form closes once saved.
    const edit = page.getByRole('button', { name: 'Edit', exact: true }).first();
    await edit.waitFor({ state: 'visible', timeout: 30_000 });
    await edit.click();
    const valueField = page.getByLabel('Key 1 value', { exact: true });
    await expect(valueField).toBeVisible({ timeout: 15_000 });
    // 3. A value is shown as set; 1. never as the key, behind "show" either.
    const shownValue = await valueField.inputValue();
    const show = page.getByRole('button', { name: /show/i }).first();
    if (await show.count()) await show.click();
    const shownAfterShow = await valueField.inputValue();
    const html = await page.content();
    keep({ shownValue, shownAfterShow, pageHoldsKey: html.includes(KEY) });
    expect(shownValue).toBe(MASK);
    expect(shownAfterShow).not.toContain(KEY);
    expect(html).not.toContain(KEY);

    // 2. Saved untouched: the key stays in the file, and no mask goes there.
    await page.getByRole('button', { name: 'Save', exact: true }).first().click();
    // Saved: the form closes and the list is back (a save that fails keeps the form open, Not saved in its row).
    await expect(valueField).toHaveCount(0, { timeout: 15_000 });
    await expect(page.getByRole('button', { name: 'Edit', exact: true }).first()).toBeVisible({ timeout: 15_000 });
    const fileAfter = JSON.parse(fs.readFileSync(mcpFile, 'utf8'));
    keep({ fileAfter });
    expect(fileAfter.mcpServers.docs.env).toEqual({ DOCS_API_KEY: KEY });
    expect(JSON.stringify(fileAfter)).not.toContain(MASK);
    expect(JSON.parse(fs.readFileSync(claudeSettings, 'utf8')).env).toEqual({ ANTHROPIC_API_KEY: KEY });
    await page.screenshot({ path: test.info().outputPath('end.png') });
  } finally {
    await app.close();
    await removeHome(home);
  }
});
