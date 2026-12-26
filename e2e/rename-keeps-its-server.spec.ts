import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { launchSandboxed, listenForErrors, recordValues, removeHome, stepShot } from './fixture.mjs';
import { startStandIn, MODEL_ID } from './stand-in-openai-endpoint.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * An agent on a model server, given another name in Edit agent: it stays on its server, with its model (2.1.3).
 *
 * The real app on a sandbox HOME, one agent for each program Tars runs on a server, and a server that is a stand-in on
 * this computer. No agent is started, and nothing leaves the machine.
 *
 * How it fails, written before the code (2026-12-26):
 * 1. Renamed, an agent leaves its server: it would start again on the person's own account.
 * 2. The save is refused, or changes its program or its model.
 * 3. An uncaught error in the page.
 *
 * The artefact: values.json (each record after its save), one picture a program, app.log.
 * Again: npx playwright test e2e/rename-keeps-its-server.spec.ts
 */

const EP = 'ep-0b1226';
const PROGRAMS = ['claude', 'codex', 'pi', 'qwen-code', 'opencode', 'kilo'];
const at = { createdAt: '2026-12-26T08:00:00.000Z', lastActivity: '2026-12-26T08:00:00.000Z' };

test('an agent on a model server is renamed, and keeps its server and its model', async () => {
  test.setTimeout(4 * 60_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-rename-'));
  const project = path.join(home, 'projects', 'demo');
  const dir = path.join(home, '.tars');
  for (const d of [project, dir]) fs.mkdirSync(d, { recursive: true });
  const standin = await startStandIn({ key: `e2e-endpoint-key-${randomBytes(6).toString('hex')}`, log: test.info().outputPath('endpoint-requests.jsonl') });

  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify(PROGRAMS.map((provider, i) => ({
    id: `cccc3333-0000-4000-8000-00000000000${i}`, name: `On ${provider}`, character: 'robot', status: 'idle', provider, role: 'worker',
    permissionMode: 'normal', projectPath: project, skills: [], endpointId: EP, model: MODEL_ID, ...at,
  })), null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({
    autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9',
    inferenceEndpoints: [{ id: EP, name: 'Remote host', baseUrl: standin.baseUrl, models: [MODEL_ID], approved: true, approvedBaseUrl: standin.baseUrl, holdMaxSeconds: 30, extraHeaders: {}, approvedExtraHeaders: {} }],
  }, null, 2));

  type Record_ = { id: string; name?: string; provider?: string; endpointId?: string; model?: string };
  const records = (): Record_[] => {
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'agents.json'), 'utf8')) as { agents?: Record_[] } | Record_[];
    return Array.isArray(saved) ? saved : saved.agents ?? [];
  };
  const errors: string[] = [];
  let app: ElectronApplication | undefined;
  try {
    app = await launchSandboxed(electron, home, { env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(32182), DOROTHY_E2E: '1' } });
    const appLog = test.info().outputPath('app.log');
    app.process().stdout?.on('data', (d) => fs.appendFileSync(appLog, d));
    app.process().stderr?.on('data', (d) => fs.appendFileSync(appLog, d));
    const page = await app.firstWindow();
    listenForErrors(page, errors);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });

    const after: Record<string, Record_ | undefined> = {};
    for (const [i, provider] of PROGRAMS.entries()) {
      const id = `cccc3333-0000-4000-8000-00000000000${i}`;
      await page.locator(`[data-agent-card="${id}"]`).getByRole('button', { name: 'edit', exact: true }).click({ timeout: 60_000 });
      const edit = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: 'Edit agent', exact: true }) });
      await edit.getByRole('textbox', { name: 'Agent name', exact: true }).fill(`Renamed ${provider}`);
      await stepShot(page, `edit-${provider}`);
      await edit.getByRole('button', { name: 'Save changes', exact: true }).click();
      await expect(edit, `2: ${provider} saved`).toHaveCount(0, { timeout: 15_000 });
      await expect.poll(() => records().find((a) => a.id === id)?.name, { timeout: 15_000 }).toBe(`Renamed ${provider}`);
      after[provider] = records().find((a) => a.id === id);
      recordValues({ after, errors });
      expect.soft(after[provider], `1, 2: ${provider}`).toMatchObject({ provider, endpointId: EP, model: MODEL_ID });
    }
    expect(errors, '3: errors in the page').toEqual([]);
  } finally {
    await app?.close().catch(() => { /* gone */ });
    await standin.close();
    await removeHome(home);
  }
});
