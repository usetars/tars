import { test, expect, _electron as electron, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { LATEST_RELEASE, WHATS_NEW_STORAGE_KEY } from '@/data/changelog';
import { launchSandboxed, listenForErrors, markWhatsNewSeen, recordValues, stepShot, removeHome } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * The Usage page's tiles, provider rows and budget rows when a price is not known (2.1.0, BAC-906 line 9), in the
 * real app, on #929's contract: a ledger row's `costKnown: false`, and the transcripts' `unpricedModels`. Frame:
 * `Usage · a price not known`, and its light copy.
 *
 * The sandbox holds a Claude transcript of three days ago on claude-opus-5, which a catalogue marked fresh prices at
 * $1 a million tokens in and $2 out ($2.00), and a usage ledger with an OpenCode turn of today on a model nothing
 * prices (no cost recorded: costKnown false).
 *
 * Written before the code. How it can fail (on the base, every one reads a priced $ figure):
 * 1. 14 days: TOTAL COST reads $2.00 as if all were priced, rather than ≥ $2.00 with why under it; TODAY reads
 *    $0.00 rather than unknown;
 * 2. the provider rows: OpenCode reads - or $0.00 rather than unknown, or Claude loses its $2.00;
 * 3. the budget: OpenCode's row reads $0.00 this month;
 * 4. 24 hours: TOTAL COST reads $0.00 rather than unknown;
 * 5. anywhere in the tiles, the provider card or the budget, $0.00.
 *
 * The artefact: a screenshot per step, the last in light, and values.json with each figure read.
 */

const SPLASH = 'div.fixed.inset-0.z-\\[200\\]';

test('a cost Tars cannot price reads unknown, or at least the priced part, in the tiles, the providers and the budget', async () => {
  test.setTimeout(240_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-usage-unknown-price-'));
  const dir = path.join(home, '.tars');
  const project = path.join(home, 'projects', 'tars');
  for (const folder of [dir, project]) fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agents.json'), '[]');
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9' }));
  fs.writeFileSync(path.join(dir, 'model-catalog.json'), JSON.stringify({
    anthropic: { models: { 'claude-opus-5': { id: 'claude-opus-5', name: 'Claude Opus 5', cost: { input: 1, output: 2, cache_read: 0.1, cache_write: 1.25 } } } },
  }));
  fs.writeFileSync(path.join(dir, 'model-catalog.meta.json'), JSON.stringify({ fetchedAt: Date.now() }));

  const now = new Date();
  const threeDaysAgo = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 3, 12, 0).toISOString();
  const transcript = path.join(home, '.claude', 'projects', project.replace(/[^a-zA-Z0-9]/g, '-'), 'sess-priced.jsonl');
  fs.mkdirSync(path.dirname(transcript), { recursive: true });
  fs.writeFileSync(transcript, JSON.stringify({
    type: 'assistant', requestId: 'req_1', timestamp: threeDaysAgo,
    message: { id: 'msg_1', model: 'claude-opus-5', usage: { input_tokens: 1_000_000, output_tokens: 500_000 } },
  }) + '\n');
  // A turn of today on a model nothing prices: no cost recorded.
  fs.writeFileSync(path.join(dir, 'usage-ledger.jsonl'), JSON.stringify({
    ts: new Date(now.getTime() - 5 * 60_000).toISOString(), provider: 'opencode', model: 'mystery-coder-1',
    inputTokens: 600_000, outputTokens: 12_500, transport: 'pty',
  }) + '\n');

  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31396), DOROTHY_E2E: '1' },
  });
  const errors: string[] = [];
  const seen: Record<string, unknown> = {};
  try {
    const page = await app.firstWindow();
    listenForErrors(page, errors);
    await markWhatsNewSeen(page, WHATS_NEW_STORAGE_KEY, String(LATEST_RELEASE.id));
    await page.setViewportSize({ width: 1440, height: 900 });
    const open = async (p: Page) => {
      await p.goto(`${DEV_URL}/usage`, { waitUntil: 'domcontentloaded' });
      await expect(p.locator('[data-stat="TOTAL COST"]')).toBeVisible({ timeout: 90_000 });
      await expect(p.locator(SPLASH)).toHaveCount(0, { timeout: 15_000 });
      await expect(p.locator('[data-stat="TOTAL COST"] [data-loading]')).toHaveCount(0, { timeout: 90_000 });
    };
    const stat = async (caption: string) => ({
      value: (await page.locator(`[data-stat="${caption}"] [data-value]`).innerText()).trim(),
      sub: (await page.locator(`[data-stat="${caption}"] [data-sub]`).innerText()).trim(),
    });
    const providerCost = async (provider: string) => (await page.locator(`[data-provider-row="${provider}"] [data-cell="cost"]`).innerText()).trim();
    const noFree = async () => {
      const texts = await page.locator('[data-stat], [data-provider-row], [data-budget]').allInnerTexts();
      for (const text of texts) expect(text).not.toContain('$0.00');
    };

    await open(page);
    await page.getByRole('radio', { name: '14 days' }).click();

    // 1. 14 days: at least the priced part, and why; today unknown.
    await expect(page.locator('[data-stat="TOTAL COST"] [data-value]')).toHaveText('≥ $2.00', { timeout: 60_000 });
    seen.total = await stat('TOTAL COST');
    expect(seen.total).toEqual({ value: '≥ $2.00', sub: 'a model has no price' });
    seen.today = await stat('TODAY');
    expect(seen.today).toEqual({ value: 'unknown', sub: 'a model has no price' });

    // 2. The provider rows.
    seen.providers = { claude: await providerCost('claude'), opencode: await providerCost('opencode') };
    expect(seen.providers).toEqual({ claude: '$2.00', opencode: 'unknown' });

    // 3. The budget: OpenCode's row this month.
    const budget = page.locator('[data-budget]').filter({ hasText: 'OpenCode' });
    seen.budget = (await budget.innerText()).trim();
    expect(seen.budget).toContain('unknown this month');
    await noFree();
    await stepShot(page, '01-fourteen-days');

    // 4. 24 hours: only the turn of no price.
    await page.getByRole('radio', { name: '24 hours' }).click();
    await expect(page.locator('[data-stat="TOTAL COST"] [data-value]')).toHaveText('unknown', { timeout: 60_000 });
    seen.day = await stat('TOTAL COST');
    expect(seen.day).toEqual({ value: 'unknown', sub: 'a model has no price' });
    await noFree();
    await stepShot(page, '02-twenty-four-hours');

    // Light, as its copy of the frame draws it.
    await page.evaluate(() => localStorage.setItem('tars-theme', 'light'));
    await open(page);
    await page.getByRole('radio', { name: '14 days' }).click();
    await expect(page.locator('[data-stat="TOTAL COST"] [data-value]')).toHaveText('≥ $2.00', { timeout: 60_000 });
    await stepShot(page, '03-light');

    recordValues({ seen, pageErrors: errors });
    expect(errors, errors.join('\n')).toEqual([]);
  } finally {
    await app.close().catch(() => { /* gone */ });
    await removeHome(home);
  }
});
