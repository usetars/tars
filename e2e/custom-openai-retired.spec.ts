import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { launchSandboxed, recordValues, removeHome, stepShot } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * One place for a model server of one's own (2.1.0, the owner's order of 2026-12-18): Settings > AI providers >
 * Custom (OpenAI-compatible) is the list of model servers. The old Custom (OpenAI-compatible) provider (Claude Code
 * through Tars's translator on one address, the customOpenAI* settings) takes no new agent, as Gemini CLI; an agent
 * already on it keeps running on its settings, which nothing moves.
 *
 * The real app on a sandbox HOME, twice: a fresh home, and a home where the old setting was filled before 2.1.0
 * with an agent on it. Lead, the project's orchestrator, calls create_agent through the real mcp-orchestrator.
 * Asserted:
 * 1. fresh home: the Custom row, open, shows the model servers ([data-model-servers]); the AI providers list has
 *    no "previous setting" row ([data-provider-row="previous-custom"]), and no page shows the old block
 *    ([data-previous-setting]);
 * 2. old setting filled: the list has its "Claude Code on one address · previous setting" row, which opens the old
 *    block ([data-previous-setting="custom-openai"]), with the address that was saved.
 *    Since the settings' series 2 (#961, frame 2.24) the old block is on a page of its own, reached by that row:
 *    the markers [data-custom-openai-legacy] and "CLAUDE CODE ON ONE ADDRESS" are gone from src/, and counting them
 *    proved nothing any more (QA's port of 18/12, red on the old marker's absence and on a mutant that shows the row).
 * 3. create_agent with provider custom-openai is refused, with the reason that names the model servers;
 * 4. the agent already on custom-openai starts from the window, its CLI pointed at Tars's translator (/custom), as
 *    before.
 * 5. a link to a block lands on it however long main takes to read the settings (BAC-1058, written before its fix): it
 *    opened AI providers' list, not Custom's page, and left General at its top, when the read took over 200 ms, the
 *    page having forgotten the block while it still said « Loading your settings ». The read is slowed by 1.5 s here
 *    (main's own settings:get, wrapped), so that the machine's speed decides nothing.
 * 6. a link to a block still waiting for the settings is forgotten when the window goes elsewhere before they are read
 *    (BAC-1058, the Audit's finding, written before its fix): Settings in the global sidebar, or a section that names
 *    nothing, left the page pulled back to the old block (system, or Custom's page for inference-endpoints) once the
 *    settings were drawn. A normal pass from one link to another, and the error screen followed by Retry, still land
 *    on the block. The read is slowed by 2.5 s here; the sidebar click is asserted to have kept the window.
 * Red on feat/settings-redesign at 84fa9889b2: 3 (the agent is created) and 1 and 2 (the row holds the old fields).
 * 1 and 2 need #961's row (Tars-Frontend); 3 and 4 are fix/custom-openai-not-offered's.
 * The artefact: values.json (create_agent's answer, the launch's argv and env, what each home's row shows) and the
 * screenshots.
 */

const LEAD = 'dddd4444-0000-4000-8000-0000000000f4';
const OLD = 'cccc3333-0000-4000-8000-0000000000f3';
const ADDRESS = 'https://models.example.test/v1';
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
type Reply = { result?: { content?: Array<{ text?: string }>; isError?: boolean }; error?: unknown };
type Api = { electronAPI: { agent: { start(p: { id: string; prompt: string }): Promise<unknown>; list(): Promise<Array<{ id: string; cliRunning?: boolean }>> } } };

function seedHome(prefix: string, oldSetting: boolean) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const project = path.join(home, 'projects', 'demo');
  const dir = path.join(home, '.tars');
  const bin = path.join(home, 'bin');
  for (const d of [project, dir, bin]) fs.mkdirSync(d, { recursive: true });
  const launches = path.join(home, 'claude-launches.jsonl');
  const claude = path.join(bin, 'claude');
  // A claude stand-in: it records its arguments and the address it was pointed at, then waits at rest.
  fs.writeFileSync(claude, [
    `#!${process.execPath}`,
    `require('fs').appendFileSync(${JSON.stringify(launches)}, JSON.stringify({ argv: process.argv.slice(2), base: process.env.ANTHROPIC_BASE_URL ?? null, provider: process.env.CLAUDE_PROVIDER ?? null }) + '\\n');`,
    "if (process.stdin.isTTY) process.stdin.setRawMode(true);",
    "process.stdin.on('data', () => {});",
    "process.stdout.write('claude stand-in ready\\n');",
    '',
  ].join('\n'), { mode: 0o755 });
  const at = '2026-12-18T08:00:00.000Z';
  const agent = (id: string, name: string, role: string, extra: Record<string, unknown>) => ({
    id, name, character: 'robot', status: 'idle', role, projectPath: project, skills: [], permissionMode: 'normal', createdAt: at, lastActivity: at, ...extra,
  });
  const agents = [agent(LEAD, 'Lead', 'orchestrator', { provider: 'claude' })];
  if (oldSetting) agents.push(agent(OLD, 'Olde', 'worker', { provider: 'custom-openai', model: 'old-model', cliPath: claude }));
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify(agents, null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({
    autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', cliPaths: { claude },
    ...(oldSetting ? { customOpenAIEnabled: true, customOpenAIBaseUrl: ADDRESS, customOpenAIModel: 'old-model' } : {}),
  }, null, 2));
  return { home, project, launches };
}

/**
 * The Custom row of Settings, AI providers, opened as a link to the model servers opens it. Soft: a branch without
 * #961's row fails cases 1 and 2 here, and goes on to the cases that do not depend on it.
 */
async function openCustomRow(page: Page): Promise<boolean> {
  await page.goto(`${DEV_URL}/settings?section=inference-endpoints`, { waitUntil: 'domcontentloaded' });
  const servers = page.locator('[data-model-servers]');
  await expect.soft(servers, 'the Custom row does not show the model servers').toBeVisible({ timeout: 30_000 });
  return servers.isVisible();
}

/** The AI providers list, its rows drawn (frame 2.18), and its "previous setting" row for the old provider. */
async function openProvidersList(page: Page) {
  await page.goto(`${DEV_URL}/settings?section=ai-providers`, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('[data-provider-page="list"]')).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('[data-provider-row="custom-openai"]')).toBeVisible({ timeout: 30_000 });
  return page.locator('[data-provider-row="previous-custom"]');
}

/** Lead's create_agent, through the real mcp-orchestrator with Lead's own identity. */
async function createAgentAsLead(app: ElectronApplication, home: string, project: string, port: string, args: Record<string, unknown>) {
  const dist = path.resolve('electron', 'dist');
  const identity = await app.evaluate((_e, { dist, lead }) => {
    const tokens = process.mainModule!.require(`${dist}/core/agent-tokens.js`);
    return { token: tokens.mintRunToken(lead).token as string, instance: tokens.tarsInstanceId() as string };
  }, { dist, lead: LEAD });
  const mcp: ChildProcessWithoutNullStreams = spawn(process.execPath, [path.resolve('mcp-orchestrator', 'dist', 'bundle.js')], {
    env: { PATH: process.env.PATH ?? '', HOME: home, CLAUDE_MGR_API_URL: `http://127.0.0.1:${port}`, CLAUDE_MGR_API_TOKEN: identity.token, CLAUDE_AGENT_ID: LEAD, CLAUDE_PROJECT_PATH: project, TARS_INSTANCE_ID: identity.instance },
  });
  try {
    const replies = new Map<number, (msg: Reply) => void>();
    let buffered = '';
    mcp.stdout.on('data', (chunk) => {
      buffered += chunk;
      for (let nl = buffered.indexOf('\n'); nl >= 0; nl = buffered.indexOf('\n')) {
        const line = buffered.slice(0, nl); buffered = buffered.slice(nl + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (typeof msg.id === 'number') replies.get(msg.id)?.(msg);
      }
    });
    let nextId = 1;
    const rpc = (method: string, params: unknown) => new Promise<Reply>((resolve) => { const id = nextId++; replies.set(id, resolve); mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); });
    await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } });
    mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    const reply = await Promise.race([rpc('tools/call', { name: 'create_agent', arguments: args }), sleep(60_000).then(() => ({ error: 'create_agent gave no answer in 60 s' }) as Reply)]);
    return { text: reply.result?.content?.map(c => c.text ?? '').join('\n') ?? JSON.stringify(reply.error), isError: !!reply.result?.isError || !!reply.error };
  } finally {
    mcp.kill();
  }
}

test('a fresh home: the Custom row is the model servers, and no new agent goes on the old provider', async () => {
  test.setTimeout(3 * 60_000);
  const { home, project } = seedHome('dorothy-e2e-custom-openai-fresh-', false);
  const port = apiPort(31690);
  const values: Record<string, unknown> = { home: 'fresh' };
  const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };
  let app: ElectronApplication | undefined;
  try {
    app = await launchSandboxed(electron, home, { env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: port, DOROTHY_E2E: '1' } });
    const page = await app.firstWindow();

    // 3. create_agent on custom-openai is refused, with the reason.
    const created = await createAgentAsLead(app, home, project, port, { name: 'Newcomer', provider: 'custom-openai', projectPath: project });
    keep({ createCustomOpenAI: created });
    expect.soft(created.isError, `create_agent let a new agent on custom-openai: ${created.text}`).toBe(true);
    expect.soft(created.text, 'the refusal does not name the model servers').toContain('Custom (OpenAI-compatible) is now your model servers, in Settings > AI providers.');
    expect.soft(created.text, 'the refusal ends on two periods').not.toContain('providers..');

    // 1. The row shows the model servers, and nothing of the old provider.
    const rowShown = await openCustomRow(page);
    const legacy = await page.locator('[data-previous-setting]').count();
    await stepShot(page, 'custom-row-fresh');
    const previousRow = await (await openProvidersList(page)).count();
    const caption = await page.getByText('Claude Code on one address').count();
    keep({ freshRowShown: rowShown, freshLegacyBlocks: legacy, freshPreviousRow: previousRow, freshOldCaption: caption });
    await stepShot(page, 'providers-list-fresh');
    expect.soft(legacy, 'the old provider\'s block shows on a fresh home').toBe(0);
    expect.soft(previousRow, 'the list offers the old provider\'s previous setting on a fresh home').toBe(0);
    expect.soft(caption, 'the old provider\'s name shows on a fresh home').toBe(0);
  } finally {
    await app?.close();
    await sleep(500);
    await removeHome(home);
  }
});

test('a home with the old setting filled: its block is there, and its agent still starts on it', async () => {
  test.setTimeout(3 * 60_000);
  const { home, launches } = seedHome('dorothy-e2e-custom-openai-old-', true);
  const port = apiPort(31691);
  const values: Record<string, unknown> = { home: 'old setting' };
  const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };
  let app: ElectronApplication | undefined;
  try {
    app = await launchSandboxed(electron, home, { env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: port, DOROTHY_E2E: '1' } });
    const page = await app.firstWindow();

    // 4. The agent already on custom-openai starts, its CLI pointed at Tars's translator.
    await page.evaluate((id) => (window as unknown as Api).electronAPI.agent.start({ id, prompt: '' }), OLD);
    // Waits for the launch itself: the `claude auth status` probe may be written first (run b5-co-4, pass W-co).
    const launched = () => (fs.existsSync(launches) ? fs.readFileSync(launches, 'utf8').trim().split('\n').filter(Boolean)
      .some(l => (JSON.parse(l) as { argv: string[] }).argv[0] !== 'auth') : false);
    await expect.poll(launched, { timeout: 30_000 }).toBe(true).catch(() => {});
    // Every start of the stand-in: Tars also runs it as `claude auth status`, before or after the launch (seen on the
    // VM, run b5-co-3); the launch is the one that is not that probe.
    const all = (fs.existsSync(launches) ? fs.readFileSync(launches, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []) as Array<{ argv: string[]; base: string | null; provider: string | null }>;
    const launch = all.filter(l => l.argv[0] !== 'auth').pop() ?? null;
    keep({ oldAgentRuns: all.map(l => ({ argv0: l.argv.slice(0, 2), provider: l.provider, base: l.base })), oldAgentLaunch: launch });
    expect.soft(launch, 'the agent on custom-openai did not start').toBeTruthy();
    expect.soft(launch?.provider, 'it did not start as custom-openai').toBe('custom-openai');
    expect.soft(String(launch?.base ?? ''), 'its CLI is not pointed at the translator').toMatch(/^http:\/\/127\.0\.0\.1:\d+\/custom$/);

    // 2. The old block is there, with the address that was saved: the list's "previous setting" row opens it.
    const rowShown = await openCustomRow(page);
    const previousRow = await openProvidersList(page);
    await expect.soft(previousRow, 'the list has no previous setting row for a user who filled it').toHaveCount(1, { timeout: 30_000 });
    keep({ oldPreviousRowText: (await previousRow.count()) ? (await previousRow.first().innerText()).replace(/\s+/g, ' ').trim() : '' });
    if (await previousRow.count()) await previousRow.first().click();
    const legacy = page.locator('[data-previous-setting="custom-openai"]');
    await expect.soft(legacy, 'the previous setting row does not open the old block').toHaveCount(1, { timeout: 30_000 });
    const shown = (await legacy.count()) ? await legacy.first().innerText() : '';
    const address = (await legacy.count()) ? await legacy.first().locator('input').evaluateAll(els => els.map(e => (e as HTMLInputElement).value)) : [];
    keep({ oldRowShown: rowShown, oldBlockText: shown.slice(0, 400), oldBlockInputs: address });
    await stepShot(page, 'custom-row-old-setting');
    expect.soft(await legacy.count(), 'the old setting\'s block is gone for a user who filled it').toBe(1);
    expect.soft(address, 'the saved address is not shown in it').toContain(ADDRESS);
  } finally {
    await app?.close();
    await sleep(500);
    await removeHome(home);
  }
});

test('a link to a block of Settings lands on it however long main takes to read the settings', async () => {
  test.setTimeout(3 * 60_000);
  const { home } = seedHome('dorothy-e2e-settings-link-', false);
  const values: Record<string, unknown> = {};
  const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };
  let app: ElectronApplication | undefined;
  try {
    app = await launchSandboxed(electron, home, { env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31698), DOROTHY_E2E: '1' } });
    const page = await app.firstWindow();
    // A window small enough that General's last block is out of sight until it is scrolled to.
    await page.setViewportSize({ width: 1440, height: 700 });
    await page.goto(`${DEV_URL}/settings`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#settings-block-system')).toBeAttached({ timeout: 60_000 });
    await expect(page.locator('#settings-block-system'), 'General fits in the window: a scroll would prove nothing').not.toBeInViewport();
    await app.evaluate(({ ipcMain }) => {
      const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, (...a: unknown[]) => unknown> })._invokeHandlers;
      const read = handlers.get('settings:get');
      if (!read) throw new Error('no settings:get handler to slow');
      handlers.set('settings:get', async (...a: unknown[]) => { await new Promise(r => setTimeout(r, 1_500)); return read(...a); });
    });

    // A block inside a provider's page: the page opens.
    await page.goto(`${DEV_URL}/settings?section=inference-endpoints`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('[data-provider-page]')).toBeVisible({ timeout: 30_000 });
    await expect.soft(page.locator('[data-model-servers]'), 'the link to the model servers does not open them').toBeVisible({ timeout: 5_000 });
    keep({ modelServersLink: await page.locator('[data-provider-page]').first().getAttribute('data-provider-page') });
    await stepShot(page, 'link-model-servers');

    // A block of a stacked page: scrolled to.
    await page.goto(`${DEV_URL}/settings?section=system`, { waitUntil: 'domcontentloaded' });
    const system = page.locator('#settings-block-system');
    await expect(system).toBeAttached({ timeout: 30_000 });
    await expect.soft(system, 'the link to a block at the end of General leaves it out of sight').toBeInViewport({ timeout: 5_000 });
    keep({ systemLinkTop: Math.round((await system.boundingBox())?.y ?? -1) });
    await stepShot(page, 'link-this-computer');
  } finally {
    await app?.close();
    await sleep(500);
    await removeHome(home);
  }
});

// How this fails, written before the lines: a link names a block while the settings are still being read (2.5 s here),
// and the window goes elsewhere before they arrive: Settings in the global sidebar (the URL loses ?section), or a URL
// naming an unknown section. The pending target was not cancelled, so once the settings were drawn the page scrolled
// to the old block (system, at the end of General) or opened the old provider's page (Custom, for inference-endpoints)
// instead of staying where the window had gone. A normal pass from one link to another still opens the second, and
// the error screen's Retry still lands on the block.
test('a link to a block of Settings still waiting is forgotten when the window goes elsewhere', async () => {
  test.setTimeout(4 * 60_000);
  const { home } = seedHome('dorothy-e2e-settings-forget-', false);
  const values: Record<string, unknown> = {};
  const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };
  let app: ElectronApplication | undefined;
  try {
    app = await launchSandboxed(electron, home, { env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31698), DOROTHY_E2E: '1' } });
    const page = await app.firstWindow();
    // A window small enough that General's last block is out of sight until it is scrolled to.
    await page.setViewportSize({ width: 1440, height: 700 });
    await page.goto(`${DEV_URL}/settings`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator('#settings-block-system')).toBeAttached({ timeout: 60_000 });
    await expect(page.locator('#settings-block-system'), 'General fits in the window: a scroll would prove nothing').not.toBeInViewport();
    await app.evaluate(({ ipcMain }) => {
      const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, (...a: unknown[]) => unknown> })._invokeHandlers;
      const read = handlers.get('settings:get');
      if (!read) throw new Error('no settings:get handler to slow');
      const g = globalThis as unknown as { __settingsReads?: number; __settingsFail?: boolean };
      g.__settingsReads = 0;
      g.__settingsFail = false;
      handlers.set('settings:get', async (...a: unknown[]) => {
        g.__settingsReads = (g.__settingsReads ?? 0) + 1;
        await new Promise(r => setTimeout(r, 2_500));
        if (g.__settingsFail) throw new Error('settings read failed (E2E)');
        return read(...a);
      });
    });
    const reads = () => app!.evaluate(() => (globalThis as unknown as { __settingsReads?: number }).__settingsReads ?? 0);
    // The page calls settings:get from an effect: its call proves the window is hydrated and follows its address.
    const openWhileReading = async (section: string) => {
      const before = await reads();
      await page.goto(`${DEV_URL}/settings?section=${section}`, { waitUntil: 'domcontentloaded' });
      await expect.poll(reads, { timeout: 15_000 }).toBeGreaterThan(before);
    };
    // Until 3.0.0 this was the classic sidebar's Settings link: the same change of the address, the window kept.
    const toPlainSettings = () => page.evaluate(() => { window.history.pushState(null, '', '/settings'); });
    const keepWindow = () => page.evaluate(() => { (window as unknown as { __qaSameWindow?: boolean }).__qaSameWindow = true; });
    const sameWindow = () => page.evaluate(() => (window as unknown as { __qaSameWindow?: boolean }).__qaSameWindow === true);
    const system = page.locator('#settings-block-system');
    const inViewport = (locator: typeof system) => locator.evaluate(el => { const r = el.getBoundingClientRect(); return r.bottom > 0 && r.top < window.innerHeight; });

    // 1. A link to system, still waiting, then the address without a section: the page stays at the top of General.
    await openWhileReading('system');
    await keepWindow();
    await toPlainSettings();
    await expect(page).toHaveURL(/\/settings\/?$/);
    expect(await sameWindow(), 'the new address reloaded the window instead of changing the query in place').toBe(true);
    await expect(system).toBeAttached({ timeout: 30_000 });
    await sleep(700);
    keep({ systemAfterSidebar: await inViewport(system) });
    await expect.soft(system, 'a pending link to system pulled General back down after Settings was clicked').not.toBeInViewport();
    await expect.soft(page.locator('#settings-block-general'), 'the page did not stay at the top of General').toBeInViewport();
    await stepShot(page, 'forgot-system-sidebar');

    // 2. A link to inference-endpoints, still waiting, then the address without a section: the AI providers list opens.
    await openWhileReading('inference-endpoints');
    await keepWindow();
    await toPlainSettings();
    await expect(page).toHaveURL(/\/settings\/?$/);
    expect(await sameWindow(), 'the new address reloaded the window instead of changing the query in place').toBe(true);
    await expect(page.locator('[data-provider-page]')).toBeVisible({ timeout: 30_000 });
    await sleep(700);
    keep({ pageAfterSidebar: await page.locator('[data-provider-page]').first().getAttribute('data-provider-page') });
    await expect.soft(page.locator('[data-model-servers]'), 'a pending link to the model servers still opened Custom after Settings was clicked').toHaveCount(0);
    await expect.soft(page.locator('[data-provider-page="list"]'), 'the AI providers list is not what Settings opened').toBeVisible();
    await stepShot(page, 'forgot-inference-sidebar');

    // 3. A link to system, still waiting, then an unknown section: the page stays at the top of General.
    await openWhileReading('system');
    await page.evaluate(() => { window.history.pushState(null, '', '/settings?section=no-such-section'); });
    await expect(page).toHaveURL(/\/settings\/?\?section=no-such-section$/);
    await expect(system).toBeAttached({ timeout: 30_000 });
    await sleep(700);
    keep({ systemAfterUnknown: await inViewport(system) });
    await expect.soft(system, 'a pending link to system pulled General back down after the URL named an unknown section').not.toBeInViewport();
    await expect.soft(page.locator('#settings-block-general'), 'the page did not stay at the top of General after an unknown section').toBeInViewport();
    await stepShot(page, 'forgot-system-unknown');

    // 4. A normal pass from one link to another, still waiting: the second link opens its page and its block.
    await openWhileReading('system');
    await page.evaluate(() => { window.history.pushState(null, '', '/settings?section=inference-endpoints'); });
    await expect(page).toHaveURL(/\/settings\/?\?section=inference-endpoints$/);
    await expect(page.locator('[data-provider-page]')).toBeVisible({ timeout: 30_000 });
    await expect.soft(page.locator('[data-model-servers]'), 'a second link followed while the first was waiting did not open the model servers').toBeVisible({ timeout: 5_000 });
    keep({ secondLinkPage: await page.locator('[data-provider-page]').first().getAttribute('data-provider-page') });
    await stepShot(page, 'second-link-model-servers');

    // 5. The read fails, the error screen shows, Retry succeeds: the waiting link still lands on its block.
    await app.evaluate(() => { (globalThis as unknown as { __settingsFail?: boolean }).__settingsFail = true; });
    await page.goto(`${DEV_URL}/settings?section=system`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByText('Could not read your settings.'), 'the error screen did not show').toBeVisible({ timeout: 30_000 });
    await app.evaluate(() => { (globalThis as unknown as { __settingsFail?: boolean }).__settingsFail = false; });
    await page.getByRole('button', { name: 'Retry' }).click();
    await expect.soft(system, 'Retry did not land on the block the link named').toBeInViewport({ timeout: 10_000 });
    keep({ retrySystemTop: Math.round((await system.boundingBox())?.y ?? -1) });
    await stepShot(page, 'retry-this-computer');
  } finally {
    await app?.close();
    await sleep(500);
    await removeHome(home);
  }
});
