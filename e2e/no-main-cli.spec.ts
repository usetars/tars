import { test, expect, _electron as electron } from '@playwright/test';
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, listenForErrors, recordValues, removeHome, splashGone, stepShot } from './fixture.mjs';
import { computer, seed, type Found } from './first-start-home';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * No CLI is the main one (BAC-1174, the owner's rule of 2026-12-23): on a computer with Codex and no Claude Code, Tars
 * opens on Codex.
 *
 * The real app on a sandbox HOME whose PATH holds a stand-in named `codex` that logs its launch, and no other CLI. The
 * fleet, as an older Tars left it: `old`, saved with no provider, and `newer`, on a provider this Tars does not have.
 *
 * Asserted:
 * 0. the ground: Tars finds codex, and no claude (a machine with one in a system folder says so here);
 * 1. the launch splash names no single program, with Hermes made never to answer;
 * 2. New agent opens on Codex, and the agent it makes is on codex and starts that program;
 * 3. New team opens with its six members on Codex;
 * 4. New template opens on Codex and offers every CLI; a built-in template opens on Codex too;
 * 5. `old` is on claude, written in agents.json, as it ran; `newer` is kept as it is, and its start is refused by
 *    name, no program launched;
 * 6. no error in the page;
 * 7. a new Tars set up from its first screen, with Codex alone, then with a server of models alone (an Ollama whose
 *    list of models is read, Claude Code there and signed out; then a server of the user's own): the first project's
 *    orchestrator is on that program, with a model the server has, on the screen before it is made and in the fleet after;
 *    with a server of the user's own and Claude Code there, signed out, it runs on Claude Code, which asks before it acts;
 * 8. with a server of the user's own and Qwen Code alone, New agent, New team and a built-in template open on Qwen Code on
 *    that server, and the template's agent is made there;
 * 9. with that server and no program to use it, New agent, New team, a template's Use and the assistant each say which to
 *    install, their button closed, and no agent is made.
 * Red on 4ca83d4611: 1 says "connecting to Hermes", 2 to 4 open on Claude, 7 makes it on Claude, `old` has no provider in the file and
 * `newer` runs on Claude Code's launch line.
 * The artefact: values.json (what each form held, the fleet, the launches), the screenshots, the app's trace with
 * E2E_TRACE=on. One command: npx playwright test e2e/no-main-cli.spec.ts
 */

const STAND_IN = String.raw`
const fs = require('fs'), path = require('path');
const args = process.argv.slice(2);
if (args.includes('--version')) { process.stdout.write('codex-cli 0.163.0\n'); process.exit(0); }
if (!process.stdin.isTTY) process.exit(0);
fs.appendFileSync(path.join(process.env.HOME, 'codex.jsonl'), JSON.stringify({ agent: process.env.CLAUDE_AGENT_ID, launched: args }) + '\n');
process.stdout.write('codex stand-in ready\r\n');
process.stdin.setRawMode(true);
process.stdin.resume();
`;

type Bridge = { electronAPI: Record<string, Record<string, (...a: unknown[]) => Promise<unknown>>> };
type Kept = { id: string; name: string; provider?: string };
type Launch = { agent?: string; launched: string[] };

test('with Codex alone on the computer, new agents, teams and templates open on Codex', async () => {
  test.skip(process.platform === 'win32', 'the stand-in is a script with a shebang, which Windows does not start');
  test.setTimeout(300_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-no-main-cli-'));
  const project = path.join(home, 'projects', 'demo');
  const dir = path.join(home, '.tars');
  const bin = path.join(home, 'only-codex');
  for (const d of [project, dir, bin]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(bin, 'codex'), `#!${process.execPath}\n${STAND_IN}`, { mode: 0o755 });
  // The node of the run, never its folder: a CLI installed beside it would be found too.
  fs.writeFileSync(path.join(bin, 'node'), `#!/bin/sh\nexec '${process.execPath}' "$@"\n`, { mode: 0o755 });
  const saved = (id: string, name: string, provider?: string) => ({
    id, name, character: 'robot', provider, status: 'idle', role: 'worker', projectPath: project, skills: [], permissionMode: 'auto',
    createdAt: '2026-12-01T08:00:00.000Z', lastActivity: '2026-12-01T08:00:00.000Z',
  });
  const agentsFile = path.join(dir, 'agents.json');
  fs.writeFileSync(agentsFile, JSON.stringify([saved('old', 'Old Agent'), saved('newer', 'Newer Agent', 'from-a-newer-tars')], null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({
    autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', defaultProjectPath: project,
  }));
  const log = path.join(home, 'codex.jsonl');
  const launches = (): Launch[] => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as Launch) : []);
  const values: Record<string, unknown> = {};
  const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };
  const errors: string[] = [];

  const app = await launchSandboxed(electron, home, {
    env: {
      NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31993), DOROTHY_E2E: '1',
      PATH: [bin, '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(path.delimiter),
    },
  });
  try {
    const page = await app.firstWindow();
    listenForErrors(page, errors);
    await page.setViewportSize({ width: 1440, height: 900 });
    const api = <T>(group: string, name: string, ...args: unknown[]) =>
      page.evaluate(({ group, name, args }) => (window as unknown as Bridge).electronAPI[group][name](...args), { group, name, args }) as Promise<T>;
    await page.waitForFunction(() => !!(window as unknown as Partial<Bridge>).electronAPI);

    // 0. The ground.
    const found = await api<Record<string, string>>('cliPaths', 'detect');
    keep({ found: { claude: found.claude, codex: found.codex } });
    expect(found.codex, 'the stand-in is found').toBe(path.join(bin, 'codex'));
    expect(found.claude, 'no Claude Code on this machine, or this run proves nothing').toBe('');

    // 1. The splash, every line it says, with Hermes's connection never read.
    await app.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('hermes:connection:get');
      ipcMain.handle('hermes:connection:get', () => new Promise(() => {}));
    });
    await page.addInitScript(() => {
      const said = new Set<string>();
      (window as unknown as { splashSaid: Set<string> }).splashSaid = said;
      new MutationObserver(() => {
        for (const el of document.querySelectorAll('div.fixed.inset-0 span')) if (el.textContent?.trim()) said.add(el.textContent.trim());
      }).observe(document, { childList: true, subtree: true, characterData: true });
    });
    const open = async () => {
      await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
      await splashGone(page);
    };
    await open();
    const splash = await page.evaluate(() => [...(window as unknown as { splashSaid: Set<string> }).splashSaid]);
    keep({ splash });
    expect.soft(splash.join('\n'), 'the splash was read').toMatch(/reading your projects|detecting providers/);
    expect.soft(splash.join('\n')).not.toMatch(/hermes/i);

    // 5. The fleet an older Tars left, before anything is made.
    const kept = () => {
      const file = JSON.parse(fs.readFileSync(agentsFile, 'utf8')) as Kept[] | { agents: Kept[] };
      return (Array.isArray(file) ? file : file.agents).map((a) => `${a.id}:${a.provider}`);
    };
    await expect.soft.poll(kept, { timeout: 30_000, message: 'agents.json names the CLI of each' }).toEqual(['old:claude', 'newer:from-a-newer-tars']);
    const refused = await api<{ success: boolean; error?: string }>('agent', 'start', { id: 'newer', prompt: '' }).catch((err: Error) => ({ success: false, error: err.message }));
    keep({ fleet: kept(), refused });
    expect.soft(refused.success).toBe(false);
    expect.soft(refused.error).toContain('from-a-newer-tars');
    expect.soft(launches()).toEqual([]);

    // 2. New agent.
    const dialog = (title: string) => page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
    await page.getByRole('button', { name: 'New agent', exact: true }).click({ timeout: 60_000 });
    const runs = dialog('New agent').getByRole('button', { name: 'What it runs', exact: true });
    await expect.soft(runs).toHaveText(/Codex/, { timeout: 30_000 });
    keep({ newAgent: (await runs.innerText()).trim() });
    await stepShot(page, '01-new-agent');
    await dialog('New agent').getByRole('button', { name: 'Create and start', exact: true }).click();
    const made = async () => (await api<Kept[]>('agent', 'list')).find((a) => a.id !== 'old' && a.id !== 'newer');
    await expect.poll(async () => (await made())?.provider, { timeout: 60_000, message: 'the agent made' }).toBe('codex');
    const madeId = (await made())!.id;
    await expect.soft.poll(() => launches().map((l) => l.agent), { timeout: 60_000, message: 'it started codex' }).toContain(madeId);
    keep({ made: await made(), launches: launches() });

    // 3. New team.
    await open();
    await page.getByRole('button', { name: 'New team', exact: true }).click({ timeout: 60_000 });
    const team = dialog('New team');
    await expect.soft(team.getByRole('button', { name: 'Codex', exact: true })).toHaveCount(6, { timeout: 30_000 });
    expect.soft(await team.getByRole('button', { name: 'Claude', exact: true }).count()).toBe(0);
    await stepShot(page, '02-new-team');

    // 4. Templates.
    await open();
    await page.getByRole('button', { name: 'Templates', exact: true }).click({ timeout: 60_000 });
    const provider = (title: string) => dialog(title).getByRole('button', { name: 'Provider', exact: true });
    await page.getByRole('button', { name: '+ New template', exact: true }).click({ timeout: 30_000 });
    await expect.soft(provider('New template')).toHaveText(/Codex/, { timeout: 30_000 });
    await provider('New template').click();
    await expect(page.getByRole('option').first()).toBeVisible({ timeout: 10_000 });
    const offered = await page.getByRole('option').evaluateAll((els) => els.map((e) => e.getAttribute('data-value')));
    keep({ offered });
    await stepShot(page, '03-new-template');
    expect.soft(offered).toEqual(expect.arrayContaining(['claude', 'codex', 'qwen-code', 'antigravity', 'grok', 'opencode', 'kilo', 'pi', 'amp']));
    await provider('New template').click();
    await dialog('New template').getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.getByRole('button', { name: 'edit', exact: true }).first().click();
    await expect.soft(provider('Edit template')).toHaveText(/Codex/, { timeout: 30_000 });
    await stepShot(page, '04-built-in-template');

    // 6.
    keep({ errors });
    expect(errors).toEqual([]);
  } finally {
    await app.close();
    await removeHome(home);
  }
});

const MODEL = 'qwen3-coder:30b';
type Lead = { provider?: string; model?: string; endpointId?: string; permissionMode?: string };
const BASE_URL = 'http://127.0.0.1:9/v1';
const SERVER = { id: 'ep-000001', name: 'My server', baseUrl: BASE_URL, approvedBaseUrl: BASE_URL, approved: true, models: ['my-model'], createdAt: '2026-12-01T08:00:00.000Z' };

test('the first project runs on the program that is ready: Codex alone, then a server of models alone', async () => {
  test.setTimeout(10 * 60_000);
  // An Ollama, as far as Tars asks it: what it has pulled, one of them no agent can run on.
  const ollama = http.createServer((req, res) => {
    res.writeHead(req.url === '/api/tags' ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ models: [{ name: 'nomic-embed-text:latest' }, { name: MODEL }] }));
  });
  await new Promise<void>((resolve) => ollama.listen(0, '127.0.0.1', resolve));
  const ollamaBaseUrl = `http://127.0.0.1:${(ollama.address() as AddressInfo).port}`;
  const cases: Array<{ name: string; found: (cli: Record<string, string>) => Found; settings?: object; said: RegExp; lead: Lead }> = [
    { name: 'codex-alone', found: ({ codex }) => ({ paths: { codex } }), said: /codex/i, lead: { provider: 'codex' } },
    { name: 'ollama-alone', found: ({ claude }) => ({ paths: { claude }, ollama: 'real' }), settings: { ollamaBaseUrl }, said: /ollama · qwen3-coder:30b/i, lead: { provider: 'ollama', model: MODEL } },
    { name: 'own-server', found: ({ codex }) => ({ paths: { codex } }), settings: { inferenceEndpoints: [SERVER] }, said: /codex · my-model/i, lead: { provider: 'codex', model: 'my-model', endpointId: 'ep-000001' } },
    { name: 'own-server-claude', found: ({ claude }) => ({ paths: { claude } }), settings: { inferenceEndpoints: [SERVER] }, said: /claude · my-model/i, lead: { provider: 'claude', model: 'my-model', endpointId: 'ep-000001' } },
  ];
  const values: Record<string, unknown> = {};
  try {
    for (const { name, found, settings, said, lead } of cases) {
      const { home } = seed(name, () => {}, ['shop'], { signedIn: false });
      const file = path.join(home, '.tars', 'app-settings.json');
      const kept = JSON.parse(fs.readFileSync(file, 'utf8')) as { cliPaths: Record<string, string> };
      fs.writeFileSync(file, JSON.stringify({ ...kept, ...settings }, null, 2));
      const app = await launchSandboxed(electron, home, {
        newTars: true,
        env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31993), DOROTHY_E2E: '1' },
      });
      try {
        const page = await app.firstWindow();
        await computer(app, found(kept.cliPaths));
        await page.reload({ waitUntil: 'domcontentloaded' });
        const region = (label: string) => page.getByRole('region', { name: label, exact: true });
        await page.getByRole('button', { name: 'Start', exact: true }).click({ timeout: 300_000 });
        await region('Agents').getByRole('button', { name: 'Continue' }).click({ timeout: 60_000 });
        const project = region('First project');
        await expect(project.locator('[data-orchestrator]')).toContainText(said, { timeout: 60_000 });
        await stepShot(page, `05-${name}`);
        await project.getByRole('button', { name: 'Add 1 project' }).click();
        const leads = () => page.evaluate(async () => {
          const all = await (window as unknown as Bridge).electronAPI.agent.list() as Array<Lead & { role?: string }>;
          return all.filter((a) => a.role === 'orchestrator').map(({ provider, model, endpointId, permissionMode }) => ({ provider, model, endpointId, permissionMode }));
        });
        await expect.poll(async () => (await leads()).length, { timeout: 60_000, message: `${name}: its orchestrator is made` }).toBe(1);
        values[name] = { said: await project.innerText(), lead: (await leads())[0] };
        recordValues(values);
        const { permissionMode, ...made } = (await leads())[0];
        expect.soft(made, name).toEqual({ provider: lead.provider, model: lead.model, endpointId: lead.endpointId });
        // Claude Code's auto mode has no answer from a server of models (BAC-964).
        if (name === 'own-server-claude') expect.soft(permissionMode, name).toBe('normal');
      } finally {
        await app.close();
        await removeHome(home);
      }
    }
  } finally {
    ollama.close();
  }
});

test("with a server of one's own and no Claude Code, everything opens on a program that can use it, or says which to install", async () => {
  test.setTimeout(10 * 60_000);
  const NEEDS = 'Your model server needs Qwen Code, OpenCode or Kilo: install one first';
  const values: Record<string, unknown> = {};
  for (const there of [true, false]) {
    const name = there ? 'server-qwen-code' : 'server-no-program';
    const { home, bin } = seed(name, () => {}, ['shop'], { signedIn: false });
    const file = path.join(home, '.tars', 'app-settings.json');
    const kept = JSON.parse(fs.readFileSync(file, 'utf8')) as { cliPaths: Record<string, string> };
    // The recorder that stands for a CLI, under Qwen Code's name.
    const qwen = path.join(bin, path.basename(kept.cliPaths.codex).replace('codex', 'qwen'));
    if (there) fs.copyFileSync(kept.cliPaths.codex, qwen);
    fs.writeFileSync(file, JSON.stringify({
      ...kept, cliPaths: there ? { qwencode: qwen } : {}, inferenceEndpoints: [SERVER], defaultProjectPath: path.join(home, 'work', 'shop'),
    }, null, 2));
    const app = await launchSandboxed(electron, home, {
      newTars: true,
      env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31993), DOROTHY_E2E: '1' },
    });
    try {
      const page = await app.firstWindow();
      await computer(app, { paths: there ? { qwencode: qwen } : {} });
      const dialog = (title: string | RegExp) => page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
      const agents = () => page.evaluate(async () => {
        const all = await (window as unknown as Bridge).electronAPI.agent.list() as Lead[];
        return all.map(({ provider, model, endpointId }) => ({ provider, model, endpointId }));
      });
      const open = async (button: string) => {
        await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
        await splashGone(page);
        await page.getByRole('button', { name: button, exact: true }).click({ timeout: 60_000 });
      };
      const said: Record<string, unknown> = {};

      if (!there) {
        // 9. The assistant.
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.getByRole('button', { name: 'Start', exact: true }).click({ timeout: 300_000 });
        const step = page.getByRole('region', { name: 'Agents', exact: true });
        await expect.soft(step.getByText('needs Qwen Code, OpenCode or Kilo', { exact: true })).toBeVisible({ timeout: 60_000 });
        await expect.soft(step.getByRole('button', { name: 'Continue' })).toBeDisabled();
        await stepShot(page, `06-${name}-assistant`);
      }

      // 8, 9. New agent.
      await open('New agent');
      const agent = dialog('New agent');
      if (there) {
        await expect.soft(agent.getByRole('button', { name: 'What it runs', exact: true })).toHaveText(/Qwen Code/, { timeout: 30_000 });
        await expect.soft(agent.getByRole('button', { name: 'Model', exact: true })).toHaveText(/my-model/);
      } else {
        await expect.soft(agent.getByText(NEEDS)).toBeVisible({ timeout: 30_000 });
      }
      await expect.soft(agent.getByRole('button', { name: 'Create and start', exact: true })).toBeEnabled({ enabled: there });
      said.agent = await agent.innerText();
      await stepShot(page, `06-${name}-new-agent`);

      // 8, 9. New team.
      await open('New team');
      const team = dialog('New team');
      if (there) await expect.soft(team.getByRole('button', { name: 'Qwen Code', exact: true })).toHaveCount(6, { timeout: 30_000 });
      else await expect.soft(team.getByText(NEEDS)).toBeVisible({ timeout: 30_000 });
      await expect.soft(team.getByRole('button', { name: /^Deploy 6 agents$/ })).toBeEnabled({ enabled: there });
      said.team = await team.innerText();
      await stepShot(page, `06-${name}-new-team`);

      // 8, 9. A built-in template, used.
      await open('Templates');
      await page.getByRole('button', { name: 'use', exact: true }).first().click({ timeout: 30_000 });
      const use = dialog(/^Use /);
      await use.getByRole('button', { name: 'Select a project…', exact: true }).click();
      await page.getByRole('option').filter({ hasText: 'shop' }).first().click();
      const create = use.getByRole('button', { name: /^Create/ });
      if (there) {
        await create.click();
        await expect.soft.poll(agents, { timeout: 60_000, message: "the template's agent is made on the server" }).toEqual([{ provider: 'qwen-code', model: 'my-model', endpointId: 'ep-000001' }]);
      } else {
        await expect.soft(use.getByText(NEEDS)).toBeVisible();
        await expect.soft(create).toBeDisabled();
        expect.soft(await agents()).toEqual([]);
      }
      await stepShot(page, `06-${name}-template`);
      values[name] = { ...said, agents: await agents() };
      recordValues(values);
    } finally {
      await app.close();
      await removeHome(home);
    }
  }
});
