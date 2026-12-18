import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { launchSandboxed, listenForErrors, recordValues, removeHome, stepShot } from './fixture.mjs';
import { writeFakeClis } from './fake-clis.mjs';
import { startStandIn, MODEL_ID } from './stand-in-openai-endpoint.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * The traces window (#599), on #596's native traces, driven by its owner in the real app: Settings, AI & Providers,
 * Inference endpoints, and Traces, Upload. The endpoint is e2e/stand-in-openai-endpoint.mjs on loopback, with a key
 * made for the run; another stand-in plays the address an agent moves the endpoint to. Lead, the project's
 * orchestrator, works through the real mcp-orchestrator with its own token; Worker is a qwen-code agent (the qwen
 * stand-in of e2e/fake-clis.mjs), recorded once the owner put it on the endpoint.
 *
 * How it can fail, written before it ran (QA, 19/11):
 * 1. Settings has no Inference endpoints, or the endpoint added there is not saved approved, its models not read
 *    with its key, or it is not checked.
 * 2. The key comes back to the window: in the form opened again, in the page, or in endpoints.list.
 * 3. Plain http: an endpoint on a private address (loopback) needs the owner's switch; one on a public address is
 *    saved without it; or the row does not say unencrypted.
 * 4. An agent moves the endpoint's address: the row does not say its key is to be set again, the window offers no
 *    approval of the new address, or approving it hands the new address a key.
 * 5. Upload (one share switch since the owner's decision of 01/12: no notice, no preview): an address sets sharing on
 *    without the switch, or the switch can be turned on with no address; what would leave is not the scrubbed document
 *    (the upload's dry run, read in main: it holds the endpoint's key, a secret the session carried, the sandbox's
 *    home, the endpoint's name or address); a new address keeps the old consent.
 *    5b. (QA's M7, 20/11) the address typed while the view still reads its settings is lost: the field took typing
 *    before them, its Enter was dropped, and the read that came in then wiped it. The spec slows that read by 3 s, as a
 *    loaded machine does, and types only once the field is enabled.
 *    5c. (QA, the Audit's L4 on #599, 23/11) the upload view's plain http switch saves nothing when it is moved: a
 *    public http address main refused stays refused while the switch says it is allowed.
 *    5d. (QA, the Audit's L3 and L5 on #599, 23/11) the deletion's states, with a back-office stand-in that registers
 *    this install and refuses its DELETE (403): the refusal is not said, or the deletion is not kept owed ("Delete
 *    again", "Give up this deletion"); a deletion, a give-up or an acknowledgment that main fails (a full disk: its own
 *    handler wrapped to throw ENOSPC, then put back) is not said in its box in main's own reason ("not deleted: no
 *    space left on device. Nothing was forgotten; try again.", "not acknowledged: no space left on device. OK tries
 *    again."), or says Electron's or the system's words around it (the channel's name, "ENOSPC"), or ends a sentence
 *    twice ("403 forbidden.."); or the view does not read main again after it, so a give-up that removed the install,
 *    then failed, is not said as given up ("given up, though Tars could not finish: no space left on device") and
 *    does not come back as the deletion cleared by itself. And (QA, the Audit 2's rule b on #946, 17/12) a DELETE the
 *    address answers 404, a page not there yet, is said failed or done instead of running ("the deletion is running",
 *    Give up this deletion shown, Delete again not, still owed in main, one DELETE asked).
 *    5e. (QA, the Audit's L1 on #599, 24/11; the switch since 01/12) a consent main cannot save (its handler wrapped
 *    to throw ENOSPC) is not said under the switch in main's own reason ("no space left on device"), the switch reads
 *    on, a consent is saved, or anything is asked of the back-office before the next turn on saves it.
 * 6. Never record closed models is not on in a Tars that never set it, or it says nothing of the providers' terms.
 * 7. An uncaught error in the page.
 * Since the owner's series 2 of 18 December (#956, #966; the Audit of #956, section 5): Traces, Upload and Never record
 * closed models are off the screen. 6 is main's setting, on, and no switch; 5 is Settings, General, Session
 * recording, the address set through main's own call (no field): 5b is a switch taking a click before the block's
 * slowed read; 5c is main refusing a public http address, no leave offered by the window; 5d and 5e are said on the
 * lines of Delete everything sent and Share recordings (`not deleted · <reason>`, `not changed · <reason>`), and the
 * deletion cleared has nothing left to acknowledge in the window, main's state alone saying it.
 * Red on #596's head (caefc8874), which has no window: 6 and 1 find no Inference endpoints in Settings.
 * Red on #599 at edd6070bb (the view before M7's fix): 5b, every run (its field is never off, the address is wiped).
 * Red on #599 at 704038b2d (before 03b29c61f), both runs: 5c (nothing saved, the refusal still said) and 5d's three
 * failures (none said, main not read again after the deletion or the acknowledgment, three uncaught rejections).
 * The artefact: values.json (each step's views, the stand-ins' request logs as seen), step screenshots, the app's log.
 */

const LEAD = 'dddd4444-0000-4000-8000-0000000000a1';
const WORKER = 'eeee5555-0000-4000-8000-0000000000a2';
const ENDPOINT = 'Remote host';
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
type Reply = { result?: { content?: Array<{ text?: string }>; isError?: boolean }; error?: unknown };
type View = { id: string; name: string; baseUrl: string; keySet: boolean; approved: boolean; approvedBaseUrl?: string; allowPlainHttp?: boolean; plainHttp: boolean; models: string[] };
type Api = { electronAPI: Record<string, Record<string, (...a: unknown[]) => Promise<unknown>>> };
const lines = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []) as Array<{ method?: string; url?: string; headers?: Record<string, string> }>;


/** The share switch's line, on and off with an address, as UploadView.tsx says it: the owner's words of 17/12, since
 * training is a switch of its own (e2e/traces-share-and-training.spec.ts). On, it names the address set, here never
 * Tars's traces server (the Audit's L1 on #931: it named Tars's server whatever the address). */
const SHARE_ON = (url: string) => `On. The full sessions recorded on this computer go to the traces server at ${url}: every request and answer, and the code and files the agents read, with secrets masked first. Sessions recorded before you turned this on go too. People and AI agents at Tars may read and replay them to measure and improve agents, and they are also used to train models. Each model server is told the agent, session and install of every request. Turning this off stops sending; Delete everything sent, below, erases what the server holds.`;
const SHARE_OFF = 'Off. Nothing about your sessions leaves this computer.';

test('the traces window: an endpoint added with its key never shown back, plain http, a moved address approved, the upload consent and its preview, closed models off by default', async () => {
  test.setTimeout(6 * 60_000);
  const home = fs.mkdtempSync('/tmp/dorothy-e2e-traces-window-');
  const project = path.join(home, 'projects', 'project-a');
  const dir = path.join(home, '.tars');
  for (const d of [project, dir]) fs.mkdirSync(d, { recursive: true });
  execFileSync('git', ['init', '-q', project]);
  const fakes = writeFakeClis(home, ['qwen-code']);
  const fakeLog = path.join(home, 'fake-cli.jsonl');
  const endpointLog = test.info().outputPath('endpoint-requests.jsonl');
  const movedLog = test.info().outputPath('moved-address-requests.jsonl');
  const key = `e2e-window-key-${randomBytes(6).toString('hex')}`;
  const keyAgain = `e2e-window-key-again-${randomBytes(6).toString('hex')}`;
  const secret = `Zq9${randomBytes(5).toString('hex')}Wv7`;
  const standin = await startStandIn({ key, log: endpointLog });
  const moved = await startStandIn({ log: movedLog });
  // The back-office (5d): registers this install, takes what is sent, and refuses the deletion (403, then 404 for rule b).
  let deleteAnswer: [number, unknown] = [403, { error: 'forbidden' }];
  const backOfficeLog = test.info().outputPath('back-office-requests.jsonl');
  const backOffice = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const route = (req.url ?? '').replace(/^\/traces/, '');
      const [status, body]: [number, unknown] = req.method === 'POST' && route === '/v1/installs'
        ? [201, { installId: 'e2e-install', token: `e2e-install-token-${randomBytes(6).toString('hex')}` }]
        : req.method === 'DELETE' && route === '/v1/installs/me' ? deleteAnswer
          : req.method === 'POST' && route === '/v1/blobs/missing' ? [200, { missing: [] }]
            : [200, {}];
      fs.appendFileSync(backOfficeLog, `${JSON.stringify({ method: req.method, url: req.url, auth: req.headers.authorization ? 'present' : 'none', bytes: Buffer.concat(chunks).length, status })}\n`);
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    });
  });
  await new Promise<void>(resolve => backOffice.listen(0, '127.0.0.1', () => resolve()));
  const backOfficeUrl = `http://127.0.0.1:${(backOffice.address() as AddressInfo).port}/traces`;

  const agent = (id: string, name: string, extra: Record<string, unknown>) => ({
    id, name, character: 'robot', status: 'idle', permissionMode: 'bypass', projectPath: project, skills: [],
    createdAt: '2026-11-19T08:00:00.000Z', lastActivity: '2026-11-19T08:00:00.000Z', ...extra,
  });
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([
    agent(LEAD, 'Lead', { provider: 'claude', role: 'orchestrator' }),
    agent(WORKER, 'Worker', { provider: 'qwen-code', traces: true, cliPath: fakes['qwen-code'] }),
  ], null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  // The project's opt-in and the pair are set as a user would have set them before (their own views are not this
  // spec's); no endpoint at all: the owner adds it in the window. excludeClosedModels is never set (6).
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({
    autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', cliPaths: { qwencode: fakes['qwen-code'] },
    // An address the user emptied (since 2.1.0, settings that never named one take the default trace address): the
    // view's empty-address state, then an address typed (5).
    traces: { record: true, projects: [project], capBytes: 1024 ** 3, retentionDays: 30, pairs: [{ harness: 'qwen-code', models: '*' }], uploadUrl: '' },
  }, null, 2));

  const port = apiPort(31942);
  const dist = path.resolve('electron', 'dist');
  const values: Record<string, unknown> = {};
  const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };
  const errors: string[] = [];
  const servers: ChildProcessWithoutNullStreams[] = [];
  let app: ElectronApplication | undefined;
  try {
    app = await launchSandboxed(electron, home, { env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: port, DOROTHY_E2E: '1' } });
    const appLog = test.info().outputPath('app.log');
    app.process().stdout?.on('data', (d) => fs.appendFileSync(appLog, d));
    app.process().stderr?.on('data', (d) => fs.appendFileSync(appLog, d));
    const page: Page = await app.firstWindow();
    listenForErrors(page, errors);
    await page.setViewportSize({ width: 1440, height: 900 });
    const api = <T>(group: string, name: string, ...args: unknown[]) =>
      page.evaluate(({ group, name, args }) => ((window as unknown as Api).electronAPI[group][name])(...args), { group, name, args }) as Promise<T>;
    const views = () => api<View[]>('endpoints', 'list');

    const openEndpoints = async () => {
      // The model servers by their link (e2e/settings-pages.mjs): a block of AI providers on the shell, inside its Custom row from chapter c2 on, which only the link opens.
      await page.goto(`${DEV_URL}/settings?section=inference-endpoints`, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('button', { name: 'Add a model server', exact: true })).toBeVisible({ timeout: 30_000 });
    };
    const form = page.locator('[data-endpoint-form]');
    const row = (name: string) => page.locator(`[data-endpoint="${name}"]`);

    // 6. Closed models left out, as Tars ships: main's setting, on, since the owner's series 2 took the switch and its
    // warning off the screen (#956) and kept the default in force (#969).
    await openEndpoints();
    const closedModels = {
      setting: (await api<{ excludeClosedModels?: boolean }>('traces', 'settings')).excludeClosedModels,
      switches: await page.getByRole('switch', { name: 'Never record closed models', exact: true }).count(),
    };
    keep({ closedModels });
    expect.soft(closedModels, 'closed models in a Tars that never set it').toEqual({ setting: true, switches: 0 });
    await stepShot(page, '1-model-servers');

    // 1, 3. An endpoint on loopback, plain http with no switch, its key typed once.
    await page.getByRole('button', { name: 'Add a model server', exact: true }).click();
    await form.getByLabel('Model server name').fill(ENDPOINT);
    await form.getByLabel('Address').fill(standin.baseUrl);
    await form.getByLabel('Key').fill(key);
    // No traces switch: the owner's approval, which this save gives, turns the endpoint's traces on (01/12).
    await expect.soft(form.getByRole('switch', { name: 'Allows traces', exact: true }), 'an endpoint trace switch').toHaveCount(0);
    const plainOnLoopback = await form.getByRole('switch', { name: 'Allow plain http to this address', exact: true }).getAttribute('aria-checked');
    await stepShot(page, '2-adding-on-loopback');
    await form.getByRole('button', { name: 'Add the model server', exact: true }).click();
    await expect(form).toHaveCount(0, { timeout: 60_000 });
    // The row is one line since chapter c2 (#961, frame 2.02): its key said in the address's title, never its value.
    await expect(row(ENDPOINT).locator('[title="a key is set"]')).toHaveCount(1, { timeout: 15_000 });
    await expect(row(ENDPOINT)).toContainText('1 model');
    const added = (await views()).find(v => v.name === ENDPOINT)!;
    keep({ plainOnLoopback, added, addedRow: await row(ENDPOINT).innerText(), endpointSawOnAdd: lines(endpointLog).map(r => ({ method: r.method, url: r.url, keyed: r.headers?.authorization === `Bearer ${key}` })) });
    expect.soft(plainOnLoopback, 'the plain http switch on loopback').toBe('false');
    expect.soft(added, 'the endpoint added').toMatchObject({ approved: true, keySet: true, plainHttp: true, allowPlainHttp: false, models: [MODEL_ID] });
    expect.soft(added, 'a trace setting in the view').not.toHaveProperty('allowTraces');
    expect.soft(await row(ENDPOINT).innerText(), 'its row').toContain(`${standin.baseUrl} · unencrypted`);
    expect.soft(lines(endpointLog).some(r => r.method === 'GET' && /\/v1\/models$/.test(String(r.url)) && r.headers?.authorization === `Bearer ${key}`), 'its models read with its key').toBe(true);

    // 2. The key, never shown back.
    await row(ENDPOINT).getByRole('button', { name: ENDPOINT, exact: true }).click();
    const keyShown = await form.getByLabel('Key').inputValue();
    const pageHtml = await page.content();
    keep({ keyShown, keyInPage: pageHtml.includes(key), keyInList: JSON.stringify(await views()).includes(key) });
    expect.soft(keyShown, 'the key field of the form opened again').toBe('a key is set · never shown');
    expect.soft(pageHtml.includes(key), 'the key in the page').toBe(false);
    expect.soft(JSON.stringify(await views()).includes(key), 'the key in endpoints.list').toBe(false);
    await stepShot(page, '3-opened-again');
    await form.getByRole('button', { name: 'Cancel', exact: true }).click();

    // 3. Plain http to a public address: refused without the owner's switch, taken with it.
    await page.getByRole('button', { name: 'Add a model server', exact: true }).click();
    await form.getByLabel('Model server name').fill('Public plain');
    await form.getByLabel('Address').fill('http://203.0.113.10/v1');
    await form.getByRole('button', { name: 'Add the model server', exact: true }).click();
    await expect(form.getByText(/A public address takes https/)).toBeVisible({ timeout: 15_000 });
    const refusedWithout = (await views()).some(v => v.name === 'Public plain');
    await form.getByRole('switch', { name: 'Allow plain http to this address', exact: true }).click();
    await expect(form.getByText('allowed by you: unencrypted', { exact: true })).toBeVisible();
    await stepShot(page, '4-public-plain-allowed');
    // The window then reads its models and checks it: an address that answers nothing, 15 s each at most.
    await form.getByRole('button', { name: 'Add the model server', exact: true }).click();
    await expect(form).toHaveCount(0, { timeout: 90_000 });
    const publicPlain = (await views()).find(v => v.name === 'Public plain');
    keep({ refusedWithout, publicPlain, publicRow: await row('Public plain').innerText() });
    expect.soft(refusedWithout, 'saved without the switch').toBe(false);
    expect.soft(publicPlain, 'saved with it').toMatchObject({ allowPlainHttp: true, plainHttp: true, approved: true });
    expect.soft(await row('Public plain').innerText(), 'its row').toContain('http://203.0.113.10/v1 · unencrypted');

    // A session to preview: the owner puts Worker on the endpoint, Lead sends it a task carrying a secret.
    const moveWorker = await api<{ success: boolean; error?: string }>('agent', 'update', { id: WORKER, endpointId: added.id, model: MODEL_ID });
    keep({ moveWorker });
    expect(moveWorker.success, `Worker on the endpoint: ${moveWorker.error}`).toBe(true);
    const identity = await app.evaluate((_e, { dist, lead }) => {
      const tokens = process.mainModule!.require(`${dist}/core/agent-tokens.js`);
      return { token: tokens.mintRunToken(lead).token as string, instance: tokens.tarsInstanceId() as string };
    }, { dist, lead: LEAD });
    const mcp = spawn(process.execPath, [path.resolve('mcp-orchestrator', 'dist', 'bundle.js')], {
      env: { PATH: process.env.PATH ?? '', HOME: home, CLAUDE_MGR_API_URL: `http://127.0.0.1:${port}`, CLAUDE_MGR_API_TOKEN: identity.token, CLAUDE_AGENT_ID: LEAD, CLAUDE_PROJECT_PATH: project, TARS_INSTANCE_ID: identity.instance },
    });
    servers.push(mcp);
    const replies = new Map<number, (msg: Reply) => void>();
    let buffered = '';
    mcp.stdout.on('data', (chunk) => {
      buffered += chunk;
      for (let at = buffered.indexOf('\n'); at >= 0; at = buffered.indexOf('\n')) {
        const line = buffered.slice(0, at); buffered = buffered.slice(at + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (typeof msg.id === 'number') replies.get(msg.id)?.(msg);
      }
    });
    let nextId = 1;
    const rpc = (method: string, params: unknown) => new Promise<Reply>((resolve) => { const id = nextId++; replies.set(id, resolve); mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); });
    await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } });
    mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    const lead = async (tool: string, args: Record<string, unknown>) => {
      const reply = await Promise.race([rpc('tools/call', { name: tool, arguments: args }), sleep(120_000).then(() => ({ error: `${tool} gave no answer in 120 s` }) as Reply)]);
      return { tool, text: reply.result?.content?.map(c => c.text ?? '').join('\n') ?? JSON.stringify(reply.error), isError: !!reply.result?.isError || !!reply.error };
    };
    await page.evaluate((id) => ((window as unknown as Api).electronAPI.agent.start)({ id, prompt: '' }), WORKER);
    await expect.poll(async () => lines(fakeLog).some((e: Record<string, unknown>) => e.launch && e.agent === WORKER), { timeout: 30_000 }).toBe(true);
    const sent = await lead('send_message', { id: WORKER, message: `Run the probe and report what it printed. The staging password: ${secret}` });
    const done = await lead('wait_for_agent', { id: WORKER, timeoutSeconds: 90 });
    await expect.poll(async () => (await api<{ sessions: unknown[] }>('traces', 'list', {})).sessions.length, { timeout: 30_000 }).toBeGreaterThan(0);
    keep({ sent, done });

    // 5. Upload. Since the owner's series 2 of 18 December (#956, #966: session recording all or nothing, no Upload
    // view, no address field) it is Settings, General, Session recording, and the address is main's setting, set here
    // through main's own call (traces.setSettings). With no address the switch is off and cannot be turned on; an
    // address set, it stays off, what would leave said in sight; what would leave is scrubbed (the upload's dry run, read
    // in main); on only after its question; a new address turns sharing off.
    // 5b: the block's read of its settings slowed by 3 s, as on a loaded machine (main's own handler, wrapped, then put
    // back): no switch takes a click before it.
    await app.evaluate(({ ipcMain }) => {
      const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, (...args: unknown[]) => unknown> })._invokeHandlers;
      const read = handlers.get('traces:settings');
      if (!read) throw new Error('no traces:settings handler to slow');
      (globalThis as Record<string, unknown>).__tarsQaTracesSettings = read;
      handlers.set('traces:settings', async (...args: unknown[]) => { await new Promise(r => setTimeout(r, 3_000)); return read(...args); });
    });
    await page.goto(`${DEV_URL}/settings?section=session-recording`, { waitUntil: 'domcontentloaded' });
    const share = page.getByRole('switch', { name: 'Share recordings', exact: true });
    const record = page.getByRole('switch', { name: 'Record sessions', exact: true });
    const shareValue = page.locator('[data-share-value]');
    const shareWhat = page.locator('[data-share-what]');
    await expect(record).toBeVisible({ timeout: 60_000 });
    const beforeRead = { record: await record.isEnabled(), share: await share.isEnabled() };
    await expect(record, 'the record switch, once its settings are read').toBeEnabled({ timeout: 30_000 });
    // No address: nothing for it to send to, and no field to set one (#976: « Not available », never a setting the
    // window no longer has).
    await expect(shareValue).toHaveText('Not available', { timeout: 15_000 });
    await expect.soft(share, 'the switch with no address').toBeDisabled();
    await app.evaluate(({ ipcMain }) => {
      const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, unknown> })._invokeHandlers;
      handlers.set('traces:settings', (globalThis as Record<string, unknown>).__tarsQaTracesSettings);
    });
    keep({ beforeRead });
    expect.soft(beforeRead, 'a switch that takes a click before its settings are read').toEqual({ record: false, share: false });
    const setAddress = async (url: string) => {
      const answer = await api<{ ok: boolean; error?: string }>('traces', 'setSettings', { uploadUrl: url });
      // The block reads its settings as it opens and on main's traces:changed, which a settings write does not send
      // (the window saved its own address, and read the answer): opened again, as the owner would.
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(record, 'the block has read its settings again').toBeEnabled({ timeout: 30_000 });
      await expect(shareValue).not.toHaveText('reading', { timeout: 30_000 });
      return answer;
    };
    const firstAddress = await setAddress('http://127.0.0.1:9/traces');
    await expect(shareValue, 'an address set, sharing still off').toHaveText(SHARE_OFF, { timeout: 15_000 });
    await expect(shareWhat, 'what would leave, in sight before the switch').toHaveText(SHARE_ON('http://127.0.0.1:9/traces'));
    await expect(share, 'the switch, once an address is set').toBeEnabled({ timeout: 15_000 });
    const beforeConsent = await api<{ uploadConsentAt?: string; uploadUrl?: string }>('traces', 'settings');
    await stepShot(page, '5-share-off');
    // What would leave, as the upload builds it: scrubbed.
    const traceId = (await api<{ sessions: Array<{ traceId: string }> }>('traces', 'list', {})).sessions[0]?.traceId;
    const dry = await app.evaluate((_e, { d, id }) => process.mainModule!.require(`${d}/services/traces-runtime.js`).previewUpload(id), { d: dist, id: traceId }) as { counts?: Record<string, number> } | null;
    const doc = JSON.stringify(dry);
    keep({ firstAddress, beforeConsent, masked: dry?.counts ?? null, preview: doc.slice(0, 4000) });
    expect.soft(beforeConsent, 'the address saved, and no consent until the switch').toMatchObject({ uploadUrl: 'http://127.0.0.1:9/traces' });
    expect.soft(beforeConsent.uploadConsentAt, 'a consent before the switch').toBeUndefined();
    expect.soft(doc, 'the endpoint key in what would leave').not.toContain(key);
    expect.soft(doc, 'the secret the session carried').not.toContain(secret);
    expect.soft(doc, 'the sandbox home').not.toContain(home);
    expect.soft(doc, "the endpoint's name").not.toContain(ENDPOINT);
    expect.soft(doc, "the endpoint's address").not.toContain(standin.baseUrl);
    expect.soft(doc, 'what was masked').toMatch(/<(SECRET|HOME)_\d+>/);
    const ask = page.getByRole('dialog').filter({ hasText: 'Share your recordings?' });
    const turnOn = async (url: string) => {
      await share.click();
      await expect(ask, 'turning it on asks first, what leaves under the question').toContainText(SHARE_ON(url), { timeout: 15_000 });
      await ask.getByRole('button', { name: 'Share', exact: true }).click();
    };
    await turnOn('http://127.0.0.1:9/traces');
    await expect(shareValue).toHaveText(/^on · /, { timeout: 15_000 });
    await expect.soft(share, 'the switch on').toBeChecked();
    const consented = await api<{ uploadConsentAt?: string }>('traces', 'settings');
    await stepShot(page, '6-share-on');
    const newAddress = await setAddress('http://127.0.0.1:9/elsewhere');
    await expect(shareValue, 'a new address turns sharing off').toHaveText(SHARE_OFF, { timeout: 15_000 });
    const afterNewAddress = await api<{ uploadConsentAt?: string; uploadUrl?: string }>('traces', 'settings');
    keep({ consented, newAddress, afterNewAddress });
    expect.soft(typeof consented.uploadConsentAt, 'the consent given').toBe('string');
    expect.soft(afterNewAddress.uploadConsentAt, 'the consent kept for a new address').toBeUndefined();
    await expect.soft(share, 'the switch off after a new address').not.toBeChecked();

    // 5c. Plain http to a public back-office: main refuses it without the owner's leave, which the window no longer
    // gives (the Audit of #956: D withdrawn, no new send in plain http possible), and the address in force stays.
    type UploadSettings = { uploadUrl?: string; uploadAllowPlainHttp?: boolean; uploadConsentAt?: string; uploadDeletionOwed?: boolean };
    type UploadState = { registered?: boolean; deletionOwed?: boolean; deletionCleared?: boolean };
    const until = async <T>(read: () => Promise<T>, ok: (v: T) => boolean, ms: number): Promise<T> => {
      const end = Date.now() + ms;
      let v = await read();
      while (!ok(v) && Date.now() < end) { await sleep(250); v = await read(); }
      return v;
    };
    const publicRefused = await setAddress('http://203.0.113.10/traces');
    const refusedPublic = await api<UploadSettings>('traces', 'settings');
    const leaveOffered = await page.getByRole('switch', { name: 'Allow plain http to the back-office', exact: true }).count();
    keep({ publicRefused, refusedPublic, leaveOffered });
    expect.soft(publicRefused, 'a public http address refused').toMatchObject({ ok: false, error: expect.stringContaining('A public back-office address takes https.') });
    expect.soft(refusedPublic.uploadUrl, 'the public http address saved without the leave').toBe('http://127.0.0.1:9/elsewhere');
    expect.soft(refusedPublic.uploadAllowPlainHttp ?? false, 'a leave given').toBe(false);
    expect.soft(leaveOffered, 'a plain http switch in the window').toBe(0);

    // 5d. The deletion, with the back-office stand-in: sharing on, a pass registers this install, the DELETE is refused.
    await setAddress(backOfficeUrl);
    await expect(share, 'the back-office address saved, the switch ready').toBeEnabled({ timeout: 15_000 });
    await expect.soft(share, 'still off').not.toBeChecked();
    // 5e. A consent main cannot save (a full disk: its handler wrapped to throw ENOSPC, then put back): said on the
    // switch's line in main's own reason, the switch stays off, nothing saved and nothing sent; the next turn on saves it.
    await app.evaluate(({ ipcMain }) => {
      const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, (...args: unknown[]) => unknown> })._invokeHandlers;
      const g = globalThis as Record<string, unknown>;
      g.__tarsQaConsent = handlers.get('traces:giveUploadConsent');
      handlers.set('traces:giveUploadConsent', () => { throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }); });
    });
    await turnOn(backOfficeUrl);
    await expect.soft(shareValue, 'a consent main could not save, said on the switch').toHaveText('not changed · no space left on device', { timeout: 15_000 });
    const consentFailed = { on: await share.isChecked(), box: await shareValue.innerText().catch(() => ''), settings: await api<UploadSettings>('traces', 'settings'), asked: lines(backOfficeLog).length };
    await app.evaluate(({ ipcMain }) => {
      const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, unknown> })._invokeHandlers;
      handlers.set('traces:giveUploadConsent', (globalThis as Record<string, unknown>).__tarsQaConsent);
    });
    keep({ consentFailed });
    expect.soft(consentFailed.on, 'the switch stays off').toBe(false);
    expect.soft(consentFailed.settings.uploadConsentAt, 'a consent saved').toBeUndefined();
    expect.soft(consentFailed.asked, 'anything asked of the back-office').toBe(0);
    expect.soft(consentFailed.box, "Electron's or the system's words on the switch's line").not.toMatch(/Error invoking remote method|ENOSPC|\.\./);
    await stepShot(page, '6c0-consent-failed');
    await turnOn(backOfficeUrl);
    await expect(shareValue).toHaveText(/^on · /, { timeout: 15_000 });
    await expect(shareWhat).toHaveText(SHARE_ON(backOfficeUrl));
    // The pass main runs every 5 minutes, run now.
    const pass = await app.evaluate((_e, dist) => process.mainModule!.require(`${dist}/services/traces-runtime.js`).traceUploader().runOnce(), dist);
    const registered = await until(() => api<UploadState>('traces', 'uploadState'), s => s.registered === true, 15_000);
    keep({ pass, registered });
    expect(registered.registered, `this install registered with the back-office stand-in (the pass: ${JSON.stringify(pass)})`).toBe(true);
    const deletion = page.locator('[data-settings-row]').filter({ has: page.locator('[data-settings-label]', { hasText: /^Delete everything sent$/ }) });
    const deletionSaid = deletion.locator('[data-delete-value]');
    const deleteButton = deletion.getByRole('button', { name: 'Delete', exact: true });
    const giveUp = deletion.getByRole('button', { name: 'Give up this deletion', exact: true });
    const confirmDeletion = async () => {
      const dialog = page.getByRole('dialog').filter({ hasText: 'Delete everything this Tars sent?' });
      await dialog.getByRole('button', { name: 'Delete everything', exact: true }).click({ timeout: 15_000 });
    };
    await deleteButton.click();
    await confirmDeletion();
    await expect(deletionSaid, 'the refusal said').toHaveText('not deleted · The back-office answered 403 forbidden', { timeout: 30_000 });
    await expect(giveUp, 'the deletion kept owed').toBeVisible({ timeout: 15_000 });
    const refused = { box: await deletion.innerText(), state: await api<UploadState>('traces', 'uploadState'), settings: await api<UploadSettings>('traces', 'settings'), asked: lines(backOfficeLog), deleteAgain: await deleteButton.isEnabled() };
    await stepShot(page, '6c-deletion-refused-owed');
    keep({ refused });
    expect.soft(refused.deleteAgain, 'the owed deletion asked again').toBe(true);
    expect.soft(refused.state, 'main keeps the deletion owed').toMatchObject({ deletionOwed: true });
    expect.soft(refused.settings.uploadConsentAt, 'the consent withdrawn').toBeUndefined();
    expect.soft(refused.asked.filter(r => r.method === 'DELETE').length, 'the DELETE asked of the back-office').toBe(1);

    // Main's own handlers wrapped in place (as 5b), then put back: `traces:settings` counted, to see the block read main
    // again after each failure, and a call main fails as on a full disk.
    const handler = (channel: string, how: 'count' | 'fail' | 'fail-once-the-install-is-removed' | 'put back') => app!.evaluate(({ ipcMain }, { channel, how, dist }) => {
      const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, (...args: unknown[]) => unknown> })._invokeHandlers;
      const g = globalThis as Record<string, unknown>;
      const kept = (g.__tarsQaHandlers ??= {}) as Record<string, (...args: unknown[]) => unknown>;
      if (how === 'put back') { if (kept[channel]) handlers.set(channel, kept[channel]); delete kept[channel]; return; }
      const real = kept[channel] ?? handlers.get(channel);
      if (!real) throw new Error(`no ${channel} handler to wrap`);
      kept[channel] = real;
      if (how === 'count') {
        g.__tarsQaReads = 0;
        handlers.set(channel, (...args: unknown[]) => { g.__tarsQaReads = (g.__tarsQaReads as number) + 1; return real(...args); });
        return;
      }
      const full = () => Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
      if (how === 'fail') { handlers.set(channel, () => { throw full(); }); return; }
      // Main's give-up removes the install file first, then resets what was sent and the settings: the disk fills there.
      const installFile = process.mainModule!.require(`${dist}/services/traces-runtime.js`).TRACES_INSTALL_FILE as string;
      handlers.set(channel, () => { (process.mainModule!.require('fs') as typeof fs).rmSync(installFile, { force: true }); throw full(); });
    }, { channel, how, dist });
    const reads = () => app!.evaluate(() => (globalThis as Record<string, unknown>).__tarsQaReads as number);
    const readAgain = async (before: number) => (await until(reads, n => n > before, 5_000)) - before;
    await handler('traces:settings', 'count');

    await handler('traces:deleteEverywhere', 'fail');
    let before = await reads();
    await deleteButton.click();
    await confirmDeletion();
    await expect.soft(deletionSaid, 'a deletion main fails, said').toHaveText('not deleted · no space left on device', { timeout: 15_000 });
    const deleteFailed = { readsAfter: await readAgain(before), box: '' };
    await handler('traces:deleteEverywhere', 'put back');
    await expect.soft(giveUp, 'still owed, as main has it').toBeVisible();
    deleteFailed.box = await deletion.innerText();
    await stepShot(page, '6d-deletion-failed');

    await handler('traces:abandonDeletion', 'fail-once-the-install-is-removed');
    before = await reads();
    await giveUp.click();
    await page.getByRole('dialog').filter({ hasText: 'Give up this deletion?' }).getByRole('button', { name: 'Give up the deletion', exact: true }).click({ timeout: 15_000 });
    const giveUpFailed = { readsAfter: await readAgain(before), box: '', state: await until(() => api<UploadState>('traces', 'uploadState'), s => s.deletionOwed === false, 15_000) };
    await handler('traces:abandonDeletion', 'put back');
    await handler('traces:settings', 'put back');
    // What main recorded comes back: the install gone, the owed mark gone with it, so the deletion is given up, and the
    // window says nothing that denies it (2.1.0 said it given up, though Tars could not finish: QA's 5d on #599).
    await expect.soft(giveUp, 'given up in main, nothing left to give up').toHaveCount(0, { timeout: 15_000 });
    giveUpFailed.box = await deletion.innerText();
    await stepShot(page, '6e-give-up-failed');
    keep({ deleteFailed, giveUpFailed });
    expect.soft(giveUpFailed.state, 'main has it given up').toMatchObject({ deletionOwed: false });
    expect.soft(giveUpFailed.box, 'a give-up main holds, said not given up').not.toContain('not given up');
    expect.soft(giveUpFailed.box, "said given up, in 2.1.0's words").toContain('given up, though Tars could not finish: no space left on device');
    expect.soft(`${refused.box}\n${deleteFailed.box}\n${giveUpFailed.box}`, "Electron's or the system's words, or a sentence ended twice")
      .not.toMatch(/Error invoking remote method|ENOSPC|\.\./);
    expect.soft(deleteFailed.readsAfter, 'main read again after the failed deletion').toBeGreaterThan(0);
    expect.soft(giveUpFailed.readsAfter, 'main read again after the failed give-up').toBeGreaterThan(0);

    // 5d, rule b (the Audit 2 on #946): a DELETE the address answers 404, a page not there yet, is running, never failed
    // nor done. Sharing on again, this install registered again, the deletion asked: said running, Give up shown,
    // Delete not offered (Tars asks again by itself), still owed in main, one DELETE. Then given up, as before 4.
    deleteAnswer = [404, { error: 'not_found' }];
    await setAddress(backOfficeUrl);
    await expect(share, 'the back-office address saved, the switch ready').toBeEnabled({ timeout: 15_000 });
    if (!(await share.isChecked())) await turnOn(backOfficeUrl);
    await expect(share, 'sharing on again').toBeChecked({ timeout: 15_000 });
    const passAgain = await app.evaluate((_e, dist) => process.mainModule!.require(`${dist}/services/traces-runtime.js`).traceUploader().runOnce(), dist);
    const registeredAgain = await until(() => api<UploadState>('traces', 'uploadState'), s => s.registered === true, 15_000);
    expect(registeredAgain.registered, `registered again (the pass: ${JSON.stringify(passAgain)})`).toBe(true);
    const deletesBefore = lines(backOfficeLog).filter(r => r.method === 'DELETE').length;
    await deleteButton.click();
    await confirmDeletion();
    await expect(deletionSaid, 'a 404 to the DELETE, said running').toContainText('the deletion is running', { timeout: 30_000 });
    await expect(giveUp, 'running, it can be given up').toBeVisible({ timeout: 15_000 });
    await expect.soft(deleteButton, 'running, Tars asks again by itself').toBeDisabled();
    const running = { box: await deletion.innerText(), state: await api<UploadState>('traces', 'uploadState'), deletes: lines(backOfficeLog).filter(r => r.method === 'DELETE').length - deletesBefore };
    await stepShot(page, '6g-deletion-404-running');
    keep({ passAgain, running });
    expect(running.box, 'a 404 is never said failed').not.toContain('not deleted');
    expect(running.state, 'main keeps it owed').toMatchObject({ deletionOwed: true });
    expect(running.deletes, 'the DELETE asked once').toBe(1);
    await giveUp.click();
    await page.getByRole('dialog').filter({ hasText: 'Give up this deletion?' }).getByRole('button', { name: 'Give up the deletion', exact: true }).click({ timeout: 15_000 });
    const givenUp = await until(() => api<UploadState>('traces', 'uploadState'), s => s.deletionOwed === false, 30_000);
    expect(givenUp.deletionOwed, 'given up, no longer owed').toBe(false);

    // 4. Lead moves the endpoint's address: the key goes, the owner approves the new one in the window, sets a key again.
    const repointed = await lead('endpoint_update', { id: added.id, base_url: moved.baseUrl });
    await openEndpoints();
    await expect(row(ENDPOINT)).toContainText('new address waiting for your approval', { timeout: 15_000 });
    const waitingRow = await row(ENDPOINT).innerText();
    await stepShot(page, '7-moved-address');
    keep({ repointed, waitingRow, waitingView: (await views()).find(v => v.id === added.id) });
    // The key went with the old address: main's view says so, and the notice offers Set the key (#961: the line saying
    // it is the form's).
    expect.soft((await views()).find(v => v.id === added.id)?.keySet, 'the key gone with the old address').toBe(false);
    // What main does while the address waits: it takes no request (endpointTarget refuses it), the window says so.
    // Chapter c2's one short line (#961): no agent uses it until approved, and its key is to set again first.
    expect.soft(waitingRow, 'the notice').toContain('No agent can use it until you approve it. Set its key again first.');
    expect.soft(waitingRow, 'both addresses').toEqual(expect.stringMatching(new RegExp(`approved\\s+${standin.baseUrl.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}[\\s\\S]*new\\s+${moved.baseUrl.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}`)));
    await expect(row(ENDPOINT).getByRole('button', { name: 'set the key', exact: true })).toBeVisible();
    await row(ENDPOINT).getByRole('button', { name: 'approve the new URL', exact: true }).click();
    await expect(row(ENDPOINT)).not.toContainText('waiting for your approval', { timeout: 15_000 });
    const approved = (await views()).find(v => v.id === added.id);
    await row(ENDPOINT).getByRole('button', { name: ENDPOINT, exact: true }).click();
    await form.getByLabel('Key').fill(keyAgain);
    await form.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(form).toHaveCount(0, { timeout: 30_000 });
    await expect(row(ENDPOINT).locator('[title="a key is set"]')).toHaveCount(1, { timeout: 15_000 });
    const keyedAgain = (await views()).find(v => v.id === added.id);
    keep({ approved, keyedAgain, movedAddressSaw: lines(movedLog).map(r => ({ method: r.method, url: r.url, auth: r.headers?.authorization ? 'present' : 'none' })) });
    expect.soft(approved, 'approved in the window').toMatchObject({ approved: true, approvedBaseUrl: moved.baseUrl, keySet: false });
    expect.soft(keyedAgain, 'the key set again').toMatchObject({ keySet: true });
    expect.soft(lines(movedLog).every(r => r.headers?.authorization !== `Bearer ${key}`), 'the old key at the new address').toBe(true);
    expect.soft(JSON.stringify(await views()).includes(keyAgain), 'the new key in endpoints.list').toBe(false);
    await stepShot(page, '8-approved-key-set-again');

    // 7.
    keep({ errors });
    expect(errors).toEqual([]);
  } finally {
    for (const s of servers) s.kill();
    await app?.close().catch(() => {});
    await standin.close();
    await moved.close();
    backOffice.closeAllConnections();
    backOffice.close();
    await removeHome(home);
  }
});
