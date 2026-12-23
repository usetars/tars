import { test, expect, _electron as electron, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { execFileSync } from 'child_process';
import { launchSandboxed, listenForErrors, recordValues, removeHome, stepShot } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * Why no model of an inference endpoint can be chosen, as Edit agent, New agent and main's refusal say it (2.1.0).
 *
 * Found on 16/12 on an endpoint with no /v1/models: Edit agent said "default is no longer among the endpoint's models:
 * pick another before it starts." No list had ever been read, and there was no other model to pick.
 *
 * How it fails, written before the code:
 * 1. Edit agent names the model as gone where the endpoint's models are not known: never read, not reached, a 404, a
 *    401, an empty list. It must say which, and where to look.
 * 2. New agent says it otherwise than Edit agent.
 * 3. main's refusal of a create or a save only says to refresh the models.
 * 4. A model really gone from a list that was read loses its own sentence.
 * 5. The sentence holds the key, the endpoint's address or the words of its answer.
 * 6. An uncaught error in the page.
 * One server on the loopback stands for every endpoint, each under a path of its own. No agent is started.
 *
 * Series 2 (#961, #974, frame 2.10; QA's port of 18/12): Edit agent picks a model server's model in the Model list
 * itself, and says why a save would be refused in one line under it ([data-endpoint-blocked]), "Runs on" and "Model
 * server" gone. A model gone from a list that was read now reads "old-model is not among host-listed's models" (4).
 * New agent offers a server's models only: a server whose models were never read offers none, so no new agent can be
 * put on it in the window, and 2 is left to main's refusal of a create (3), which is unchanged.
 * The artefact: values.json (each endpoint's read, and each sentence), one picture a case, the app's log.
 */

const at = { createdAt: '2026-12-16T08:00:00.000Z', lastActivity: '2026-12-16T08:00:00.000Z' };
// Where the model servers are since chapter c2 (#961) and fix/custom-openai-not-offered (Tars-Backend-5): AI providers.
const SETTINGS = 'Check it in Settings, AI providers.';
const CASES = [
  { id: 'ep-0e0404', name: 'host-404', said: `The models of host-404 could not be read (HTTP 404). ${SETTINGS}` },
  { id: 'ep-0e0401', name: 'host-401', said: `The models of host-401 could not be read (HTTP 401). ${SETTINGS}` },
  { id: 'ep-0e0e0e', name: 'host-empty', said: `The models of host-empty could not be read (its list is empty). ${SETTINGS}` },
  { id: 'ep-0e0dea', name: 'host-closed', said: `The models of host-closed could not be read (not reached: ECONNREFUSED). ${SETTINGS}` },
  { id: 'ep-0e0000', name: 'host-unread', said: `The models of host-unread have not been read yet. ${SETTINGS}` },
  { id: 'ep-0e0aaa', name: 'host-listed', said: 'old-model is not among host-listed\'s models' },
] as const;
type Api = { electronAPI: Record<string, Record<string, (...a: unknown[]) => Promise<unknown>>> };

test('an endpoint whose models are not known says why, in Edit agent, in New agent and where main refuses', async () => {
  test.setTimeout(4 * 60_000);
  const home = fs.mkdtempSync('/tmp/dorothy-e2e-models-unread-');
  const project = path.join(home, 'projects', 'demo');
  const dir = path.join(home, '.tars');
  for (const d of [project, dir]) fs.mkdirSync(d, { recursive: true });
  execFileSync('git', ['init', '-q', project]);
  const key = `e2e-key-${randomBytes(12).toString('hex')}`;

  // Each refusal repeats the key and the address it was asked at, as a careless endpoint may.
  const server = http.createServer((req, res) => {
    const say = (status: number, body: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    const told = { error: { message: `${req.headers.authorization} refused at http://${req.headers.host}${req.url}` } };
    if (req.url === '/host-401/v1/models') say(401, told);
    else if (req.url === '/host-empty/v1/models') say(200, { object: 'list', data: [] });
    else if (req.url === '/host-listed/v1/models') say(200, { object: 'list', data: [{ id: 'new-model', object: 'model' }] });
    else say(404, told);
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  const address = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  // A port nobody listens on: opened once to have one of its own, then closed.
  const closed = http.createServer();
  await new Promise<void>(r => closed.listen(0, '127.0.0.1', () => r()));
  const closedAddress = `http://127.0.0.1:${(closed.address() as { port: number }).port}`;
  await new Promise<void>(r => closed.close(() => r()));

  const agentOf = (id: string) => `eeee5555-0000-4000-8000-000000${id.slice(3)}`;
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify(CASES.map(c => ({
    id: agentOf(c.id), name: `On ${c.name}`, character: 'robot', status: 'idle', provider: 'codex', role: 'worker', permissionMode: 'normal',
    projectPath: project, skills: [], endpointId: c.id, model: 'old-model', ...at,
  })), null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({
    autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9',
    inferenceEndpoints: CASES.map((c) => {
      const baseUrl = `${c.name === 'host-closed' ? closedAddress : address}/${c.name}/v1`;
      return { id: c.id, name: c.name, baseUrl, models: [], approved: true, approvedBaseUrl: baseUrl, holdMaxSeconds: 10, extraHeaders: {}, approvedExtraHeaders: {} };
    }),
  }, null, 2));

  const values: Record<string, unknown> = { edit: {}, refusedSave: {} };
  const errors: string[] = [];
  let app: ElectronApplication | undefined;
  try {
    app = await launchSandboxed(electron, home, { env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31988), DOROTHY_E2E: '1' } });
    const appLog = test.info().outputPath('app.log');
    app.process().stdout?.on('data', (d) => fs.appendFileSync(appLog, d));
    app.process().stderr?.on('data', (d) => fs.appendFileSync(appLog, d));
    const page: Page = await app.firstWindow();
    listenForErrors(page, errors);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window as unknown as Partial<Api>).electronAPI);
    const api = <T>(group: string, name: string, ...args: unknown[]) =>
      page.evaluate(({ group, name, args }) => ((window as unknown as Api).electronAPI[group][name] as (...a: unknown[]) => Promise<unknown>)(...args), { group, name, args }) as Promise<T>;

    const reads: Record<string, unknown> = {};
    for (const c of CASES) {
      expect((await api<{ ok: boolean }>('endpoints', 'setKey', c.id, key)).ok, `${c.name}'s key set`).toBe(true);
      if (c.name !== 'host-unread') reads[c.name] = await api('endpoints', 'refreshModels', c.id);
    }
    Object.assign(values, { reads });
    await page.reload({ waitUntil: 'domcontentloaded' });

    /**
     * The line under the endpoint and its model, in an agent form, once the form shows that endpoint: as it opens, it
     * still holds for an instant what its last opening showed (the agent before, its endpoint and its line with it).
     */
    const lineOf = async (dialog: Locator, endpoint: string) => {
      // Series 2: the line under the Model list, once it names this endpoint (each case's line does).
      const line = dialog.locator('[data-endpoint-blocked]');
      await expect(line).toContainText(endpoint, { timeout: 30_000 });
      return (await line.innerText()).trim();
    };

    // 1, 4. Edit agent, on each; 3. then main's own refusal of a save with that model.
    const edit = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: 'Edit agent', exact: true }) });
    for (const c of CASES) {
      await page.locator(`[data-agent-card="${agentOf(c.id)}"]`).getByRole('button', { name: /^Actions for / }).click({ timeout: 60_000 });
      await page.getByRole('menu', { name: /^Actions for / }).getByRole('menuitem', { name: 'Edit', exact: true }).click();
      (values.edit as Record<string, string>)[c.name] = await lineOf(edit, c.name);
      await stepShot(page, `edit-${c.name}`);
      await edit.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(edit).toHaveCount(0);
      (values.refusedSave as Record<string, unknown>)[c.name] = await api('agent', 'update', { id: agentOf(c.id), endpointId: c.id, model: 'old-model' });
    }

    // 3. main's refusal of a create (2 has no way in the window since series 2: see the header).
    const refusedCreate = await api('agent', 'create', { projectPath: project, skills: [], name: 'Nina', provider: 'codex', model: 'old-model', endpointId: CASES[0].id })
      .then(() => 'created', (err: Error) => err.message);
    Object.assign(values, { refusedCreate, errors });
    recordValues(values);

    for (const c of CASES) {
      expect.soft((values.edit as Record<string, string>)[c.name], `${c.name === 'host-listed' ? 4 : 1}: Edit agent on ${c.name}`).toBe(c.said);
      const refused = (values.refusedSave as Record<string, { success: boolean; error?: string }>)[c.name];
      expect.soft(refused.success, `3: the save on ${c.name}`).toBe(false);
      expect.soft(refused.error ?? '', `3: main's words on ${c.name}`).toContain(c.name === 'host-listed' ? 'The endpoint "host-listed" does not list the model "old-model". Refresh its models first.' : c.said);
    }
    expect.soft(refusedCreate, '3: main\'s refusal of a create').toContain(CASES[0].said);
    const sentences = JSON.stringify([values.edit, values.refusedSave, refusedCreate]);
    expect.soft(sentences.includes(key), '5: the key in a sentence').toBe(false);
    expect.soft(sentences, '5: an address in a sentence').not.toMatch(/127\.0\.0\.1|:\/\//);
    expect.soft(errors, '6: errors in the page').toEqual([]);
  } finally {
    recordValues(values);
    await app?.close().catch(() => undefined);
    server.closeAllConnections();
    await new Promise<void>(r => server.close(() => r()));
    await removeHome(home);
  }
});
