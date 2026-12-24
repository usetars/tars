import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { launchSandboxed, listenForErrors, recordValues, removeHome, stepShot } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * Tars offers Gemini CLI to no new agent, and keeps an agent already on it (2.1.0, the owner's order of 2026-12-16).
 *
 * The real app on a sandbox HOME, and the real orchestrator MCP server with the identity Tars hands agent `lead`.
 * Agent `gem` runs on gemini, through a stand-in named `gemini` that logs its launch, shows a field and waits; `w` is a
 * codex agent. The stand-in is also the gemini of CLI Paths, so every page finds Gemini CLI installed: what is not
 * offered is not offered for being absent.
 *
 * Asserted:
 * 1. Settings, Providers and CLI Paths list Gemini CLI while `gem` is on it, with no Gemini key saved (series 2,
 *    QA's port of 18/12: AI providers lists it, and its page holds its Program location);
 * 2. New agent has no Gemini tile, and "another provider" offers Antigravity and not Gemini;
 * 3. New team offers Gemini to no member;
 * 4. Edit agent of `w` offers it neither;
 * 5. create_agent and update_agent refuse it, saying why and naming Antigravity, and so do the window's own create and
 *    update; no agent is made, `w` stays on codex;
 * 6. `gem` keeps its name and its provider on its card, Edit agent shows its Gemini tile, a rename leaves it on gemini,
 *    and it starts its own CLI on its own model;
 * 7. with `gem` removed and a Gemini key saved, both pages still list it; the key cleared from its panel, they do not,
 *    and list the Antigravity CLI;
 * 8. no error in the page.
 * Red on 46a8cc41a6, before: New agent and New team offer it, all four calls take it, and Settings lists it to the end.
 * Red on f51ff7864d (1, 7): Settings never lists it, so a key saved before cannot be cleared.
 * The artefact: values.json (what each list held, each refusal, gem's launch), the screenshots, the app's trace with
 * E2E_TRACE=on. One command: npx playwright test e2e/gemini-not-offered.spec.ts
 */

const STAND_IN = String.raw`
const fs = require('fs'), path = require('path');
const args = process.argv.slice(2);
if (args.includes('--version')) { process.stdout.write('0.64.0\n'); process.exit(0); }
if (args[0] === 'mcp') process.exit(0);
fs.appendFileSync(path.join(process.env.HOME, 'gemini.jsonl'), JSON.stringify({ launched: args }) + '\n');
process.stdout.write('gemini stand-in ready\r\n');
process.stdin.setRawMode(true);
process.stdin.resume();
`;

type Bridge = { electronAPI: Record<string, Record<string, (...a: unknown[]) => Promise<unknown>>> };
type Reply = { result?: { content?: Array<{ text?: string }>; isError?: boolean }; error?: unknown };
const launches = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as { launched: string[] }) : []);

test('Gemini CLI is offered to no new agent, and an agent already on it is kept', async () => {
  test.setTimeout(300_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-gemini-not-offered-'));
  const project = path.join(home, 'projects', 'demo');
  const dir = path.join(home, '.tars');
  const bin = path.join(home, 'bin');
  for (const d of [project, dir, bin]) fs.mkdirSync(d, { recursive: true });
  const gemini = path.join(bin, 'gemini');
  fs.writeFileSync(gemini, `#!${process.execPath}\n${STAND_IN}`, { mode: 0o755 });
  const agent = (id: string, name: string, role: string, provider: string, extra: Record<string, unknown> = {}) => ({
    id, name, character: 'robot', provider, status: 'idle', role, projectPath: project, skills: [], permissionMode: 'auto',
    createdAt: '2026-12-16T08:00:00.000Z', lastActivity: '2026-12-16T08:00:00.000Z', ...extra,
  });
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([
    agent('lead', 'Project Lead', 'orchestrator', 'claude'),
    agent('w', 'Coder', 'worker', 'codex'),
    agent('gem', 'Gemini Agent', 'worker', 'gemini', { model: 'gemini-3-pro' }),
  ], null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({
    autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', cliPaths: { additionalPaths: [bin], gemini },
  }));
  const port = apiPort(31990);
  const dist = path.resolve('electron', 'dist');
  const log = path.join(home, 'gemini.jsonl');
  const values: Record<string, unknown> = {};
  const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };
  const errors: string[] = [];

  const app: ElectronApplication = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: port, DOROTHY_E2E: '1' },
  });
  let mcp: ChildProcessWithoutNullStreams | undefined;
  try {
    const page = await app.firstWindow();
    listenForErrors(page, errors);
    await page.setViewportSize({ width: 1440, height: 900 });
    const api = <T>(group: string, name: string, ...args: unknown[]) =>
      page.evaluate(({ group, name, args }) => (window as unknown as Bridge).electronAPI[group][name](...args), { group, name, args }) as Promise<T>;
    const open = async (route: string) => {
      await page.goto(`${DEV_URL}${route}`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => !!(window as unknown as Partial<Bridge>).electronAPI);
    };

    // 1. Settings.
    await open('/settings');
    // Series 2 (#961, frame 2.18; QA's port of 18/12): AI providers is one list, "Coding agents" first, a CLI not
    // found folded under "N not installed", each row opening its CLI's page, which holds its Program location.
    await page.goto(`${DEV_URL}/settings?section=ai-providers`, { waitUntil: 'domcontentloaded' });
    await expect.soft(page.locator('[data-provider-page="list"]'), 'the AI providers list').toBeVisible({ timeout: 30_000 });
    // Once the CLIs' versions are read: until then every CLI is in the group, "checking", and none is folded.
    await expect.soft(page.locator('[data-provider-group="Coding agents"]')).not.toContainText('checking', { timeout: 30_000 });
    const fold = page.locator('[data-provider-row="not-installed"]');
    if (await fold.count() && (await fold.getAttribute('aria-expanded')) !== 'true') await fold.click();
    const geminiRow = page.locator('[data-provider-row="gemini"]');
    await expect.soft(geminiRow, 'AI providers, with an agent on it').toContainText('Gemini CLI', { timeout: 30_000 });
    await stepShot(page, '01-providers-agent-alone');
    if (await geminiRow.count()) await geminiRow.click();
    await expect.soft(page.locator('[data-cli-detail="gemini"]').getByText('Program location', { exact: true }), 'its page, with its Program location').toBeVisible({ timeout: 30_000 });
    await stepShot(page, '02-cli-paths-agent-alone');

    // 2. New agent.
    await open('/agents');
    const dialog = (title: string) => page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
    // Series 2 (#974, the owner's of 18 December; QA's port of 18/12): New and Edit agent pick the provider in one list,
    // "What it runs", where the tiles and "Another provider" were: every provider it offers is an option of it.
    const offered = async (title: string, shot: string) => {
      const d = dialog(title);
      const runs = d.getByRole('button', { name: 'What it runs', exact: true });
      await expect(runs).toBeVisible({ timeout: 30_000 });
      await runs.click();
      // The menu is drawn over the page (#967) a moment after the click: read once its first option shows (run qset5-1).
      await expect(page.getByRole('option').first()).toBeVisible({ timeout: 10_000 });
      const others = await page.getByRole('option').evaluateAll((els) => els.map((e) => e.getAttribute('data-value')));
      await stepShot(page, shot);
      await runs.click();
      return { others };
    };
    await page.getByRole('button', { name: 'New agent', exact: true }).click({ timeout: 60_000 });
    const newAgent = await offered('New agent', '03-new-agent');
    keep({ newAgent });
    for (const id of ['claude', 'codex', 'grok', 'antigravity']) expect.soft(newAgent.others, `${id} is offered`).toContain(id);
    expect.soft(newAgent.others).not.toContain('gemini');

    // 3. New team: the first member's provider.
    await open('/agents');
    await page.getByRole('button', { name: 'New team', exact: true }).click({ timeout: 60_000 });
    const team = dialog('New team');
    await expect(team).toBeVisible({ timeout: 30_000 });
    // The team opens on the program that is ready here: this home's claude is signed out, its codex is there (BAC-1174).
    await team.getByRole('button', { name: 'Codex', exact: true }).first().click({ timeout: 30_000 });
    await expect(page.getByRole('option').first()).toBeVisible({ timeout: 10_000 });
    const teamProviders = await page.getByRole('option').evaluateAll((els) => els.map((e) => e.getAttribute('data-value')));
    await stepShot(page, '04-new-team');
    keep({ teamProviders });
    expect.soft(teamProviders).toContain('claude');
    expect.soft(teamProviders).not.toContain('gemini');

    // 4. Edit agent, of an agent of another provider.
    await open('/agents');
    const edit = async (id: string) => {
      await page.locator(`[data-agent-card="${id}"]`).getByRole('button', { name: /^Actions for / }).click({ timeout: 60_000 });
      await page.getByRole('menuitem', { name: 'Edit', exact: true }).click();
    };
    await edit('w');
    const editOther = await offered('Edit agent', '05-edit-codex-agent');
    keep({ editOther });
    expect.soft(editOther.others).toContain('codex');
    expect.soft(editOther.others).not.toContain('gemini');
    await dialog('Edit agent').getByRole('button', { name: 'Cancel', exact: true }).click();

    // 5. Another agent's calls, through the orchestrator's MCP server as lead, then the window's own.
    const identity = await app.evaluate((_e, { dist }) => {
      const tokens = process.mainModule!.require(`${dist}/core/agent-tokens.js`);
      return { token: tokens.mintRunToken('lead').token as string, instance: tokens.tarsInstanceId() as string };
    }, { dist });
    mcp = spawn(process.execPath, [path.resolve('mcp-orchestrator', 'dist', 'bundle.js')], {
      env: {
        PATH: process.env.PATH ?? '', HOME: home, CLAUDE_MGR_API_URL: `http://127.0.0.1:${port}`, CLAUDE_MGR_API_TOKEN: identity.token,
        CLAUDE_AGENT_ID: 'lead', CLAUDE_PROJECT_PATH: project, TARS_INSTANCE_ID: identity.instance,
      },
    });
    const replies = new Map<number, (msg: Reply) => void>();
    let buffered = '';
    mcp.stdout.on('data', (chunk) => {
      buffered += chunk;
      for (let at = buffered.indexOf('\n'); at >= 0; at = buffered.indexOf('\n')) {
        const line = buffered.slice(0, at);
        buffered = buffered.slice(at + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (typeof msg.id === 'number') replies.get(msg.id)?.(msg);
      }
    });
    let nextId = 1;
    const rpc = (method: string, params: unknown) => new Promise<Reply>((resolve) => {
      const id = nextId++;
      replies.set(id, resolve);
      mcp!.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
    const tool = async (name: string, args: Record<string, unknown>) => {
      const reply = await rpc('tools/call', { name, arguments: args });
      return reply.result?.content?.map((c) => c.text ?? '').join('\n') ?? JSON.stringify(reply.error);
    };
    await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } });
    mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    const refusals = {
      create_agent: await tool('create_agent', { name: 'Made', provider: 'gemini' }),
      update_agent: await tool('update_agent', { id: 'w', provider: 'gemini' }),
      windowCreate: await api('agent', 'create', { projectPath: project, skills: [], name: 'Made', provider: 'gemini' }).then(() => 'created', (err: Error) => err.message),
      windowUpdate: JSON.stringify(await api('agent', 'update', { id: 'w', provider: 'gemini' })),
    };
    const fleet = (await api<Array<{ id: string; name: string; provider: string }>>('agent', 'list')).map((a) => `${a.id}:${a.provider}`).sort();
    keep({ refusals, fleet });
    for (const [call, said] of Object.entries(refusals)) {
      expect.soft(said, call).toContain('18 June 2026');
      expect.soft(said, call).toContain('Antigravity CLI');
    }
    expect.soft(fleet).toEqual(['gem:gemini', 'lead:claude', 'w:codex']);

    // 6. gem, as it was.
    const card = page.locator('[data-agent-card="gem"]');
    await expect.soft(card).toContainText('Gemini Agent');
    const cardText = await card.innerText();
    expect.soft(cardText).toMatch(/gemini/);
    await edit('gem');
    const editGem = await offered('Edit agent', '06-edit-gemini-agent');
    await dialog('Edit agent').getByRole('button', { name: 'Cancel', exact: true }).click();
    // An agent on it keeps it in its own list (series 2: an option of "What it runs").
    expect.soft(editGem.others).toContain('gemini');
    const renamed = await api<{ success: boolean; agent?: { provider: string; model: string } }>('agent', 'update', { id: 'gem', provider: 'gemini', name: 'Gemini Renamed' });
    expect.soft(renamed).toMatchObject({ success: true, agent: { provider: 'gemini', model: 'gemini-3-pro' } });
    await api('agent', 'start', { id: 'gem', prompt: '' });
    await expect.poll(() => launches(log).length, { timeout: 60_000, message: 'gem started its own CLI' }).toBeGreaterThan(0);
    const launched = launches(log)[0].launched;
    keep({ cardText, editGem, renamed: renamed.success, launched, errors });
    expect.soft(launched[launched.indexOf('-m') + 1]).toBe('gemini-3-pro');
    await stepShot(page, '07-gem-started');

    // 7. A key alone, then neither: cleared where it is shown.
    const geminiKey = async () => (await api<Array<{ id: string; hasKey: boolean }>>('cliKeys', 'list')).find((k) => k.id === 'gemini')?.hasKey;
    const before = await geminiKey();
    expect((await api<{ success: boolean }>('cliKeys', 'set', 'gemini', { key: 'e2e-gemini-key-0000' })).success).toBe(true);
    await api('agent', 'remove', 'gem');
    const left = (await api<Array<{ id: string }>>('agent', 'list')).map((a) => a.id).sort();
    // Series 2 (QA's port of 18/12): the list, Gemini CLI's page and its key row there; the Program location is each
    // CLI's page's, so "CLI Paths" reads as the list itself.
    const providersList = async () => {
      await open('/settings?section=ai-providers');
      await expect(page.locator('[data-provider-page="list"]')).toBeVisible({ timeout: 30_000 });
      await expect(page.locator('[data-provider-group="Coding agents"]')).not.toContainText('checking', { timeout: 30_000 });
      const fold7 = page.locator('[data-provider-row="not-installed"]');
      if (await fold7.count() && (await fold7.getAttribute('aria-expanded')) !== 'true') await fold7.click();
      return page.locator('[data-provider-group="Coding agents"]');
    };
    let agents = await providersList();
    await expect.soft(agents, 'AI providers, with a key alone').toContainText('Gemini CLI', { timeout: 30_000 });
    await stepShot(page, '08-providers-key-alone');
    await page.locator('[data-provider-row="gemini"]').click();
    await page.locator('[data-provider-page="gemini"]').getByRole('button', { name: 'Remove', exact: true }).click();
    await page.getByRole('alertdialog', { name: "Remove Gemini CLI's key" }).getByRole('button', { name: 'Remove', exact: true }).click();
    await expect.poll(geminiKey, { timeout: 10_000 }).toBe(false);
    const after = await geminiKey();
    agents = await providersList();
    await expect.soft(agents, 'AI providers, with neither').not.toContainText('Gemini', { timeout: 10_000 });
    const providersListed = await agents.innerText();
    await stepShot(page, '09-providers-neither');
    keep({ geminiKey: { before, after }, left, providersListed, errors });
    expect.soft({ before, after }).toEqual({ before: false, after: false });
    expect.soft(left).toEqual(['lead', 'w']);
    expect.soft(providersListed).toContain('Antigravity');
    expect.soft(providersListed).not.toContain('Gemini CLI');

    // 8.
    expect.soft(errors, 'errors in the page').toEqual([]);
  } finally {
    mcp?.kill();
    await app.close();
    if (fs.existsSync(log)) fs.copyFileSync(log, test.info().outputPath('gemini.jsonl'));
    await removeHome(home);
  }
});
