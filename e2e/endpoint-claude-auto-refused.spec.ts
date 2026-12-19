import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { execFileSync } from 'child_process';
import { launchSandboxed, recordValues, removeHome } from './fixture.mjs';
import { writeFakeClis } from './fake-clis.mjs';
import { startStandIn, MODEL_ID } from './stand-in-openai-endpoint.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * Claude Code in auto mode on an inference endpoint (BAC-964). Auto mode sends
 * each tool call to Anthropic's server classifier, which an endpoint never
 * answers: the turn froze with Tars still showing it running. Tars refuses that
 * one combination wherever an agent is created, updated or started, and names
 * the modes that work instead. The real app, a stand-in Claude Code and a
 * stand-in endpoint.
 *
 * How it fails, written before the code:
 * 1. agent.create accepts claude + auto + endpoint.
 * 2. agent.update moves a bypass endpoint agent to auto, or an auto agent onto
 *    an endpoint.
 * 3. agent.start launches a seeded legacy auto endpoint agent.
 * 4. The refusal does not say why or what to use instead, or blocks bypass.
 */

const EP = 'ep-0b0964';
const LEGACY = '11111111-1111-4111-8111-111111111111';
const BYPASS = '22222222-2222-4222-8222-222222222222';
type Api = { electronAPI: Record<string, Record<string, (...a: unknown[]) => Promise<unknown>>> };
type Entry = Record<string, unknown> & { launch?: boolean; agent?: string; hook?: string };
type Agent = { id: string; provider?: string; permissionMode?: string; endpointId?: string; status: string; ptyId?: string; cliRunning?: boolean };

test('Claude Code auto mode on an inference endpoint is refused at create, update and start; bypass still starts', async () => {
  test.setTimeout(4 * 60_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-bac964-'));
  const project = path.join(home, 'projects', 'project-a');
  const dir = path.join(home, '.tars');
  for (const d of [project, dir]) fs.mkdirSync(d, { recursive: true });
  execFileSync('git', ['init', '-q', project]);
  const fakes = writeFakeClis(home, ['claude']);
  const fakeLog = path.join(home, 'fake-cli.jsonl');
  const endpointLog = test.info().outputPath('endpoint-requests.jsonl');
  const key = `e2e-endpoint-key-${randomBytes(6).toString('hex')}`;
  const standin = await startStandIn({ key, log: endpointLog });

  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([
    {
      id: LEGACY, name: 'Legacy Auto Endpoint', character: 'robot', status: 'idle', permissionMode: 'auto',
      projectPath: project, skills: [], provider: 'claude', model: MODEL_ID, endpointId: EP, cliPath: fakes.claude,
      createdAt: '2026-12-01T08:00:00.000Z', lastActivity: '2026-12-01T08:00:00.000Z',
    },
    {
      id: BYPASS, name: 'Bypass Endpoint', character: 'robot', status: 'idle', permissionMode: 'bypass',
      projectPath: project, skills: [], provider: 'claude', model: MODEL_ID, endpointId: EP, cliPath: fakes.claude,
      createdAt: '2026-12-01T08:00:00.000Z', lastActivity: '2026-12-01T08:00:00.000Z',
    },
  ], null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({
    autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', cliPaths: { claude: fakes.claude },
    inferenceEndpoints: [{ id: EP, name: 'Remote host', baseUrl: standin.baseUrl, models: [MODEL_ID], approved: true, approvedBaseUrl: standin.baseUrl, holdMaxSeconds: 30, extraHeaders: {}, approvedExtraHeaders: {} }],
  }, null, 2));

  const port = apiPort(31984);
  const values: Record<string, unknown> = {};
  const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };
  const lines = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []) as Entry[];
  let app: ElectronApplication | undefined;
  let page: Page;
  const api = <T>(group: string, name: string, ...args: unknown[]) =>
    page.evaluate(({ group, name, args }) => ((window as unknown as Api).electronAPI[group][name] as (...a: unknown[]) => Promise<unknown>)(...args), { group, name, args }) as Promise<T>;
  /** agent.create throws on refusal; the answer carries the message rather than an evaluate failure. */
  const attempt = <T>(group: string, name: string, ...args: unknown[]) =>
    page.evaluate(async ({ group, name, args }) => {
      try {
        const value = await ((window as unknown as Api).electronAPI[group][name] as (...a: unknown[]) => Promise<unknown>)(...args);
        return { ok: true as const, value };
      } catch (err) {
        return { ok: false as const, error: String((err as Error)?.message ?? err) };
      }
    }, { group, name, args }) as Promise<{ ok: boolean; value?: T; error?: string }>;
  const list = () => api<Agent[]>('agent', 'list');

  try {
    app = await launchSandboxed(electron, home, { env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: port, DOROTHY_E2E: '1' } });
    const appLog = test.info().outputPath('app.log');
    app.process().stdout?.on('data', (d) => fs.appendFileSync(appLog, d));
    app.process().stderr?.on('data', (d) => fs.appendFileSync(appLog, d));
    page = await app.firstWindow();
    await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window as unknown as Partial<Api>).electronAPI);
    expect((await api<{ ok: boolean; error?: string }>('endpoints', 'setKey', EP, key)).ok, 'the key set').toBe(true);

    // 1. Creating claude + auto + endpoint is refused before anything is made.
    const before = await list();
    const refusedCreate = await attempt('agent', 'create', {
      projectPath: project, skills: [], provider: 'claude', permissionMode: 'auto', endpointId: EP, model: MODEL_ID,
      cliPath: fakes.claude, name: 'Auto On Endpoint',
    });
    const afterCreate = await list();
    keep({ refusedCreate, agentsBefore: before.length, agentsAfter: afterCreate.length });
    expect.soft(refusedCreate.ok, '1: create accepted claude auto on an endpoint').toBe(false);
    expect.soft(refusedCreate.error ?? '', '1: says why and what to use instead').toMatch(/auto mode/i);
    expect.soft(refusedCreate.error ?? '', '1: names the endpoint').toMatch(/endpoint/i);
    expect.soft(refusedCreate.error ?? '', '1: names the classifier').toMatch(/classifier/i);
    expect.soft(refusedCreate.error ?? '', '1: names the working modes').toMatch(/bypass or normal/i);
    expect.soft(afterCreate.length, '1: no agent was created').toBe(before.length);

    // 2. Bypass on the endpoint is created, and cannot be moved to auto.
    const bypass = await api<Agent>('agent', 'create', {
      projectPath: project, skills: [], provider: 'claude', permissionMode: 'bypass', endpointId: EP, model: MODEL_ID,
      cliPath: fakes.claude, name: 'Bypass On Endpoint',
    });
    const toAuto = await api<{ success: boolean; error?: string }>('agent', 'update', { id: bypass.id, permissionMode: 'auto' });
    const afterToAuto = (await list()).find(a => a.id === bypass.id);
    keep({ bypass, toAuto, afterToAuto });
    expect.soft(bypass.provider, '2: bypass agent provider').toBe('claude');
    expect.soft(bypass.permissionMode, '2: bypass agent mode').toBe('bypass');
    expect.soft(bypass.endpointId, '2: bypass agent endpoint').toBe(EP);
    expect.soft(toAuto.success, '2: update to auto was saved').toBe(false);
    expect.soft(toAuto.error ?? '', '2: update refusal names auto mode').toMatch(/auto mode/i);
    expect.soft(afterToAuto?.permissionMode, '2: the agent stays in bypass').toBe('bypass');

    // 3. An auto claude agent cannot be moved onto an endpoint.
    const plainAuto = await api<Agent>('agent', 'create', {
      projectPath: project, skills: [], provider: 'claude', permissionMode: 'auto', cliPath: fakes.claude, name: 'Auto Local',
    });
    const toEndpoint = await api<{ success: boolean; error?: string }>('agent', 'update', { id: plainAuto.id, endpointId: EP, model: MODEL_ID });
    const afterToEndpoint = (await list()).find(a => a.id === plainAuto.id);
    keep({ plainAuto, toEndpoint, afterToEndpoint });
    expect.soft(toEndpoint.success, '3: moving an auto agent onto an endpoint was saved').toBe(false);
    expect.soft(toEndpoint.error ?? '', '3: update refusal names auto mode and endpoint').toMatch(/auto mode/i);
    expect.soft(afterToEndpoint?.endpointId, '3: the agent stays off the endpoint').toBeUndefined();

    // 4. A seeded legacy auto endpoint agent is refused at start, with no terminal.
    const legacyStart = await api<{ success: boolean; error?: string; ptyId?: string }>('agent', 'start', { id: LEGACY, prompt: '' });
    const legacy = (await list()).find(a => a.id === LEGACY);
    keep({ legacyStart, legacy, legacyLaunches: lines(fakeLog).filter(e => e.launch && e.agent === LEGACY).length });
    expect.soft(legacyStart.success, '4: start of an auto endpoint agent').toBe(false);
    expect.soft(legacyStart.error ?? '', '4: start refusal names auto mode and endpoint').toMatch(/auto mode/i);
    expect.soft(legacyStart.error ?? '', '4: start refusal names the endpoint').toMatch(/endpoint/i);
    expect.soft(legacyStart.ptyId, '4: no terminal was opened').toBeUndefined();
    expect.soft(legacy?.ptyId, '4: the agent holds no terminal').toBeUndefined();
    expect.soft(lines(fakeLog).filter(e => e.launch && e.agent === LEGACY).length, '4: the legacy CLI was not launched').toBe(0);

    // 5. Bypass on the same endpoint still starts.
    const bypassStart = await api<{ success: boolean; error?: string; ptyId?: string }>('agent', 'start', { id: BYPASS, prompt: '' });
    await expect.poll(() => lines(fakeLog).filter(e => e.launch && e.agent === BYPASS).length, { timeout: 30_000, message: 'the bypass agent\'s CLI launched' }).toBeGreaterThan(0);
    const bypassRunning = (await list()).find(a => a.id === BYPASS);
    keep({ bypassStart, bypassRunning });
    expect.soft(bypassStart.success, `5: bypass start: ${bypassStart.error ?? ''}`).toBe(true);
    expect.soft(bypassRunning?.permissionMode, '5: bypass agent stays in bypass').toBe('bypass');
    expect.soft(bypassRunning?.ptyId, '5: the bypass agent holds a terminal').toBeTruthy();
  } finally {
    await app?.close().catch(() => { /* gone */ });
    await standin.close();
    await removeHome(home);
  }
});
