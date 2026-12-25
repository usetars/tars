import { test, expect, _electron as electron, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { execFileSync } from 'child_process';
import type { AddressInfo } from 'net';
import { launchSandboxed, recordValues, removeHome, stepShot, writeNodeCli } from './fixture.mjs';
import { writeFakeClis } from './fake-clis.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * Claude Code on a model server, from the agent window (BAC-1170). The window offered a server's models to Codex, Pi,
 * Qwen Code, OpenCode and Kilo, and not to Claude Code, which the app runs on one too. A save of such an agent, its
 * name alone changed, took it off its server without a word: its next start ran on the user's own Claude account.
 *
 * How it fails, written before the code:
 * 1. An agent running Claude Code on a server, opened, renamed and saved: it loses its server or its model, or its next
 *    start does not reach the server; or the window does not show the model it runs, or drops it when the program the
 *    agent is on is picked again.
 * 2. An agent on a server, whose program the window does not offer servers to: a save takes it off its server, or is
 *    refused although nothing of what it runs was changed.
 * 3. The user picks one of Claude's own models: the agent stays on the server, or starts there; or picking it for one
 *    agent moves another.
 * 4. Claude Code in auto mode on a server is saved or created; the refusal is not the app's own sentence; or part of
 *    a refused save is kept (the name, the mode). An agent already saved that way is changed by being opened.
 * 5. New agent does not offer the server's models to Claude Code; or the agent made there is not on the server, does not
 *    start, or gets no answer from it.
 * 6. "Claude Code is signed out" is shown for an agent on a server, which needs no Claude account, or holds its save or
 *    its creation; or it is no longer shown for Claude's own models.
 * 7. An uncaught error in the page.
 * 8. New agent, which opens in auto, refuses its first create once a server's model is picked: the mode shown does not
 *    become manual, becomes bypass, or is not the one saved. The same for an agent moved to Claude Code from another
 *    program; or going back to one of Claude's own models changes the mode shown.
 *
 * The real app, its window driven as a user does. The server is a stand-in on the loopback that speaks Anthropic
 * Messages and takes its own key only. Claude Code is the stand-in of fake-clis.mjs, behind a script that says it is
 * signed out and, at the start of a session, sends one message to the address it was given, as `claude` does.
 * The artefact: values.json, one picture a step, the server's requests, the stand-in's log and the app's.
 */

const EP = 'ep-0b1170';
const MODEL = 'open-coder-local';
const KEPT = '11111111-0000-4000-8000-000000001170';
const OTHER = '22222222-0000-4000-8000-000000001170';
const LEAVES = '33333333-0000-4000-8000-000000001170';
const REFUSED = '44444444-0000-4000-8000-000000001170';
const MOVED = '55555555-0000-4000-8000-000000001170';
const IN_AUTO = '66666666-0000-4000-8000-000000001170';
const AUTO_REFUSED = 'Claude Code auto mode cannot run on an inference endpoint';
type Api = { electronAPI: Record<string, Record<string, (...a: unknown[]) => Promise<unknown>>> };
type Agent = { id: string; name?: string; provider?: string; model?: string; permissionMode?: string; endpointId?: string };
type Hit = { route: string; ownKey: boolean; model?: string; agent?: string };
type Session = { session: true; agent: string | null; address: boolean; answer?: string };

/** The server: its models, and one answer to each message, to its own key alone. */
async function modelServer(key: string, marker: string) {
  const hits: Hit[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      let body: { model?: string; messages?: Array<{ content?: string }> } = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch { /* not JSON */ }
      const route = `${req.method} ${(req.url ?? '').split('?')[0]}`;
      const ownKey = req.headers.authorization === `Bearer ${key}`;
      hits.push({ route, ownKey, model: body.model, agent: /agent=(\S+)/.exec(String(body.messages?.[0]?.content ?? ''))?.[1] });
      const say = (status: number, b: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(b)); };
      if (!ownKey) say(401, { type: 'error', error: { type: 'authentication_error', message: 'not this server\'s key' } });
      else if (route === 'GET /v1/models') say(200, { object: 'list', data: [{ id: MODEL, object: 'model' }] });
      else if (route === 'POST /v1/messages') {
        say(200, { id: `msg_${randomBytes(6).toString('hex')}`, type: 'message', role: 'assistant', model: body.model,
          content: [{ type: 'text', text: `SERVER-OK ${marker}` }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 11, output_tokens: 5 } });
      } else say(404, { type: 'error', error: { type: 'not_found_error', message: `no ${route}` } });
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, hits,
    close: () => { server.closeAllConnections(); return new Promise<void>(r => server.close(() => r())); },
  };
}

/** Claude Code, signed out, that sends one message to the address it was given when a session starts. */
const signedOutClaude = (standIn: string, log: string) => `
const fs = require('fs');
const argv = process.argv.slice(2);
const env = process.env;
const dash = argv.indexOf('--');
const named = argv.indexOf('--model');
async function session() {
  const entry = { session: true, agent: env.CLAUDE_AGENT_ID || null, address: !!env.ANTHROPIC_BASE_URL };
  if (env.ANTHROPIC_BASE_URL) {
    try {
      const res = await fetch(env.ANTHROPIC_BASE_URL + '/v1/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01', Authorization: 'Bearer ' + env.ANTHROPIC_AUTH_TOKEN },
        body: JSON.stringify({
          model: named >= 0 ? argv[named + 1] : env.ANTHROPIC_MODEL, max_tokens: 64,
          messages: [{ role: 'user', content: 'agent=' + env.CLAUDE_AGENT_ID + ' ' + (dash >= 0 ? argv.slice(dash + 1).join(' ') : '') }],
        }),
      });
      const text = await res.text();
      try { entry.answer = JSON.parse(text).content[0].text; } catch { entry.answer = res.status + ' ' + text.slice(0, 300); }
    } catch (err) { entry.answer = String(err); }
  }
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(entry) + '\\n');
}
if (argv[0] === 'auth' && argv[1] === 'status') {
  process.stdout.write(JSON.stringify({ loggedIn: false }));
  process.exitCode = 1;
} else if (['--version', '-v', 'version', 'mcp', 'auth', 'login', 'logout', 'update', 'config', 'doctor'].includes(argv[0])) {
  require(${JSON.stringify(standIn)});
} else {
  session().then(() => require(${JSON.stringify(standIn)}));
}
`;

test('an agent running Claude Code on a model server is made, edited and kept there from the window', async () => {
  test.setTimeout(8 * 60_000);
  const home = fs.mkdtempSync('/tmp/dorothy-e2e-claude-server-');
  const project = path.join(home, 'projects', 'project-a');
  const dir = path.join(home, '.tars');
  for (const d of [project, dir, path.join(home, 'cli')]) fs.mkdirSync(d, { recursive: true });
  execFileSync('git', ['init', '-q', project]);
  const key = `e2e-server-key-${randomBytes(6).toString('hex')}`;
  const marker = `MARK-${randomBytes(4).toString('hex')}`;
  const server = await modelServer(key, marker);
  const sessionLog = path.join(home, 'sessions.jsonl');
  const claude = writeNodeCli(path.join(home, 'cli', 'claude'), signedOutClaude(writeFakeClis(home, ['claude']).claude, sessionLog));

  const agent = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
    id, name, character: 'robot', status: 'idle', role: 'worker', permissionMode: 'bypass', projectPath: project, skills: [],
    provider: 'claude', model: MODEL, endpointId: EP, cliPath: claude,
    createdAt: '2026-12-23T08:00:00.000Z', lastActivity: '2026-12-23T08:00:00.000Z', ...extra,
  });
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([
    agent(KEPT, 'Kept'),
    // A program the window offers no server to: the app may learn one before the window does.
    agent(OTHER, 'Other program', { provider: 'grok', cliPath: undefined }),
    agent(LEAVES, 'Leaves'),
    agent(REFUSED, 'Refused'),
    agent(MOVED, 'Moved', { provider: 'codex', permissionMode: 'auto', cliPath: undefined }),
    // Saved before the app refused it.
    agent(IN_AUTO, 'In auto', { permissionMode: 'auto' }),
  ], null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({
    autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', cliPaths: { claude },
    inferenceEndpoints: [{ id: EP, name: 'Local server', baseUrl: server.baseUrl, models: [MODEL], approved: true, approvedBaseUrl: server.baseUrl, holdMaxSeconds: 30, extraHeaders: {}, approvedExtraHeaders: {} }],
  }, null, 2));

  const values: Record<string, unknown> = {};
  const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };
  const pageErrors: string[] = [];
  const sessions = () => (fs.existsSync(sessionLog) ? fs.readFileSync(sessionLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []) as Session[];
  const messagesOf = (id: string) => server.hits.filter(h => h.route === 'POST /v1/messages' && h.agent === id);
  /** Whether it came true in time, so a step that fails is said and the next ones still run. */
  const comes = async (what: () => boolean | Promise<boolean>, ms = 60_000) => {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 250))) if (await what()) return true;
    return false;
  };
  let app: ElectronApplication | undefined;
  try {
    app = await launchSandboxed(electron, home, { env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(32052), DOROTHY_E2E: '1' } });
    const appLog = test.info().outputPath('app.log');
    app.process().stdout?.on('data', (d) => fs.appendFileSync(appLog, d));
    app.process().stderr?.on('data', (d) => fs.appendFileSync(appLog, d));
    const page: Page = await app.firstWindow();
    page.on('pageerror', e => pageErrors.push(String(e)));
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window as unknown as Partial<Api>).electronAPI);
    const api = <T>(group: string, name: string, ...args: unknown[]) =>
      page.evaluate(({ group, name, args }) => ((window as unknown as Api).electronAPI[group][name] as (...a: unknown[]) => Promise<unknown>)(...args), { group, name, args }) as Promise<T>;
    const list = () => api<Agent[]>('agent', 'list');
    const runs = async (id: string) => {
      const a = (await list()).find(x => x.id === id);
      return { name: a?.name, provider: a?.provider, model: a?.model, permissionMode: a?.permissionMode, endpointId: a?.endpointId };
    };
    expect((await api<{ ok: boolean }>('endpoints', 'setKey', EP, key)).ok, 'the key set').toBe(true);
    // Claude Code has said it is signed out, so a line that is absent is absent for a reason.
    const signedOut = async () => (await api<{ accounts?: Array<{ id: string; signedIn: boolean | null }> }>('claudeAccounts', 'list')).accounts?.find(a => a.id === 'default')?.signedIn === false;
    expect(await comes(signedOut), 'Claude Code says it is signed out').toBe(true);

    const dialog = (title: string) => page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
    const edit = dialog('Edit agent');
    const openEdit = async (id: string) => {
      await page.locator(`[data-agent-card="${id}"]`).getByRole('button', { name: 'edit', exact: true }).click({ timeout: 60_000 });
      await expect(edit).toBeVisible({ timeout: 30_000 });
    };
    const modelOf = (d: Locator) => d.getByRole('button', { name: 'Model', exact: true });
    const signedOutLine = (d: Locator) => d.locator('[data-claude-signed-out]');
    const modeRadio = async (d: Locator, value: string) => {
      const group = d.getByRole('radiogroup', { name: 'Permission mode', exact: true });
      if (!(await group.count())) await d.getByRole('button', { name: /^Options/ }).click();
      return group.getByRole('radio', { name: value, exact: true });
    };
    const mode = async (d: Locator, value: string) => (await modeRadio(d, value)).click();
    /** The mode the selector shows: `manual` is `normal` once saved. */
    const showsMode = async (d: Locator, value: string, words: string) =>
      expect.soft(await modeRadio(d, value), words).toHaveAttribute('aria-checked', 'true');
    const pickServerModel = async (d: Locator) => {
      await modelOf(d).click();
      await page.locator(`[role="option"][data-value="@server/${EP}/${MODEL}"]`).click({ timeout: 15_000 });
    };
    const ownModel = page.locator('[role="option"]:not([data-value^="@server/"]):not([data-value="default"])').first();
    const save = () => edit.getByRole('button', { name: 'Save changes', exact: true }).click();
    /** The dialog closed by its save; one left open is closed, so the next step has the page. */
    const saved = async () => {
      const closed = await comes(async () => (await edit.count()) === 0, 30_000);
      if (!closed) await edit.getByRole('button', { name: 'Cancel', exact: true }).click();
      return closed;
    };
    const start = (id: string) => api<{ success: boolean; error?: string }>('agent', 'start', { id, prompt: 'Say hello.' });

    // 1, 6. Renamed and saved, it keeps its server and its model, and starts there.
    await openEdit(KEPT);
    await expect.soft(modelOf(edit), '1: Edit agent shows the model it runs').toHaveText(MODEL, { timeout: 15_000 });
    await expect.soft(signedOutLine(edit), '6: signed out is not said of an agent on a server').toHaveCount(0);
    await stepShot(page, '01-edit-on-a-server');
    await edit.getByLabel('Agent name').fill('Kept, renamed');
    await save();
    const keptSaved = await saved();
    const kept = await runs(KEPT);
    const keptStart = await start(KEPT);
    const keptReached = await comes(() => messagesOf(KEPT).length > 0);
    const keptAnswered = await comes(() => sessions().some(s => s.agent === KEPT), 15_000);
    keep({ keptSaved, kept, keptStart, keptMessages: messagesOf(KEPT), keptSessions: sessions().filter(s => s.agent === KEPT) });
    expect.soft(keptSaved, '1: the rename is saved').toBe(true);
    expect.soft(kept, '1: only its name changed').toEqual({ name: 'Kept, renamed', provider: 'claude', model: MODEL, permissionMode: 'bypass', endpointId: EP });
    expect.soft(keptReached, '1: its next start reaches the server').toBe(true);
    expect.soft(messagesOf(KEPT).map(h => h.model), '1: with its model').toContain(MODEL);
    expect.soft(keptAnswered && sessions().filter(s => s.agent === KEPT).map(s => s.answer), '1: and is answered').toContain(`SERVER-OK ${marker}`);

    // 2. A program the window offers no server to.
    await openEdit(OTHER);
    await edit.getByLabel('Agent name').fill('Other program, renamed');
    await save();
    const otherSaved = await saved();
    const other = await runs(OTHER);
    keep({ otherSaved, other });
    expect.soft(otherSaved, '2: the rename is saved').toBe(true);
    expect.soft(other, '2: only its name changed').toEqual({ name: 'Other program, renamed', provider: 'grok', model: MODEL, permissionMode: 'bypass', endpointId: EP });

    // 3, 6. One of Claude's own models picked: this agent leaves the server, and it alone.
    await openEdit(LEAVES);
    // The window has read the sign-in since the first dialog: absent here is not "not read yet".
    await expect.soft(signedOutLine(edit), '6: signed out is not said while it is on the server').toHaveCount(0);
    // 1. Here, where the server is left anyway: the rename above is a save with nothing else touched.
    await edit.getByRole('button', { name: 'What it runs', exact: true }).click();
    await page.locator('[role="option"][data-value="claude"]').click({ timeout: 15_000 });
    await expect.soft(modelOf(edit), '1: Claude Code picked again keeps it').toHaveText(MODEL);
    await modelOf(edit).click();
    await expect(ownModel).toBeVisible({ timeout: 15_000 });
    const picked = await ownModel.getAttribute('data-value');
    await ownModel.click();
    await expect.soft(signedOutLine(edit), '6: signed out is said for one of Claude\'s own models').toBeVisible();
    await stepShot(page, '02-claude-model-picked');
    await save();
    const leavesSaved = await saved();
    const left = await runs(LEAVES);
    await start(LEAVES);
    const leftStarted = await comes(() => sessions().some(s => s.agent === LEAVES));
    const stayed = [(await runs(KEPT)).endpointId, (await runs(OTHER)).endpointId, (await runs(REFUSED)).endpointId];
    keep({ picked, leavesSaved, left, leftSessions: sessions().filter(s => s.agent === LEAVES), leftMessages: messagesOf(LEAVES), stayed });
    expect.soft(leavesSaved, '3: the choice is saved').toBe(true);
    expect.soft(left, '3: it is on Claude\'s own model, on no server').toEqual({ name: 'Leaves', provider: 'claude', model: picked, permissionMode: 'bypass', endpointId: undefined });
    expect.soft(leftStarted, '3: it starts').toBe(true);
    expect.soft(sessions().filter(s => s.agent === LEAVES).map(s => s.address), '3: with no server\'s address').not.toContain(true);
    expect.soft(messagesOf(LEAVES), '3: the server hears nothing of it').toEqual([]);
    expect.soft(stayed, '3: the others stay on theirs').toEqual([EP, EP, EP]);

    // 4. Auto mode on a server, in a save that changes the name too: refused whole.
    const before = await runs(REFUSED);
    await openEdit(REFUSED);
    await edit.getByLabel('Agent name').fill('Half saved');
    await mode(edit, 'auto');
    await save();
    const notSaved = edit.getByRole('alert').filter({ hasText: 'Not saved' });
    const saveRefused = await comes(async () => (await notSaved.count()) > 0, 30_000);
    const saveWords = saveRefused ? await notSaved.getAttribute('title') : null;
    await stepShot(page, '03-auto-not-saved');
    if (await edit.count()) await edit.getByRole('button', { name: 'Cancel', exact: true }).click();
    const after = await runs(REFUSED);
    keep({ saveWords, before, after });
    expect.soft(saveWords ?? '', '4: the save is refused in the app\'s words').toContain(AUTO_REFUSED);
    expect.soft(after, '4: nothing of it is kept').toEqual(before);

    // 4. Already in auto on its server: opened, it still says so, and its save is refused until a mode is chosen.
    const inAutoBefore = await runs(IN_AUTO);
    await openEdit(IN_AUTO);
    await showsMode(edit, 'auto', '4: opened, it shows the mode it is saved in');
    await edit.getByLabel('Agent name').fill('In auto, renamed');
    await save();
    const inAutoRefused = await comes(async () => (await notSaved.count()) > 0, 30_000);
    const inAutoWords = inAutoRefused ? await notSaved.getAttribute('title') : null;
    if (await edit.count()) await edit.getByRole('button', { name: 'Cancel', exact: true }).click();
    const inAutoAfter = await runs(IN_AUTO);
    keep({ inAutoWords, inAutoBefore, inAutoAfter });
    expect.soft(inAutoWords ?? '', '4: its rename is refused in the app\'s words').toContain(AUTO_REFUSED);
    expect.soft(inAutoAfter, '4: and changes nothing of it').toEqual(inAutoBefore);

    // 5, 6, 8. New agent as it opens, in auto: a server's model picked, a task, and it is made at the first try.
    const made = dialog('New agent');
    const openNew = async (name: string) => {
      await page.getByRole('button', { name: '+ Agent', exact: true }).click({ timeout: 60_000 });
      await expect(made).toBeVisible({ timeout: 30_000 });
      await made.getByLabel('Agent name').fill(name);
      await made.getByRole('button', { name: 'Project', exact: true }).click();
      await page.getByRole('option').filter({ hasText: 'project-a' }).first().click();
      await made.getByPlaceholder('Describe what you want done.').fill('Say hello.');
    };
    const create = made.getByRole('button', { name: 'Create and start', exact: true });
    const beforeFirst = (await list()).map(a => a.id);
    await openNew('First try');
    await expect.soft(signedOutLine(made), '6: signed out is said before a server is picked').toBeVisible({ timeout: 15_000 });
    await showsMode(made, 'auto', '8: New agent opens in auto');
    await pickServerModel(made);
    await expect.soft(modelOf(made), '5: the server\'s model is picked').toHaveText(MODEL);
    await expect.soft(signedOutLine(made), '6: signed out is no longer said').toHaveCount(0);
    await showsMode(made, 'manual', '8: on the server it shows manual');
    await made.getByRole('button', { name: 'What it runs', exact: true }).click();
    const claudeRow = page.locator('[role="option"][data-value="claude"]');
    await expect(claudeRow).toBeVisible();
    const claudeRowSays = await claudeRow.innerText();
    await made.getByRole('button', { name: 'What it runs', exact: true }).click();
    await stepShot(page, '04-server-model-picked');
    await create.click();
    const firstMade = await comes(async () => (await made.count()) === 0, 30_000);
    if (!firstMade) await made.getByRole('button', { name: 'Cancel', exact: true }).click();
    const first = (await list()).find(a => !beforeFirst.includes(a.id))?.id ?? '';
    const firstReached = firstMade && await comes(() => messagesOf(first).length > 0);
    if (firstReached) await comes(() => sessions().some(s => s.agent === first), 15_000);
    keep({ claudeRowSays, firstMade, first: await runs(first), firstMessages: messagesOf(first), firstSessions: sessions().filter(s => s.agent === first) });
    expect.soft(claudeRowSays, '6: nor beside Claude Code in the list').not.toContain('signed out');
    expect.soft(firstMade, '8: made at the first try').toBe(true);
    expect.soft(await runs(first), '8: on the server, in the mode shown').toEqual({ name: 'First try', provider: 'claude', model: MODEL, permissionMode: 'normal', endpointId: EP });
    expect.soft(firstReached, '8: it starts there').toBe(true);
    expect.soft(sessions().filter(s => s.agent === first).map(s => s.answer), '8: and is answered').toContain(`SERVER-OK ${marker}`);

    // 4, 5. Auto chosen by hand on a server: refused, then made in bypass.
    await openNew('Made here');
    await pickServerModel(made);
    await mode(made, 'auto');
    const known = (await list()).map(a => a.id);
    await create.click();
    const notCreated = made.getByRole('alert').filter({ hasText: 'Not created' });
    await expect(notCreated, '4: auto mode on a server is not created').toBeVisible({ timeout: 30_000 });
    const createWords = await notCreated.getAttribute('title');
    const afterRefusal = (await list()).map(a => a.id);
    await stepShot(page, '05-auto-not-created');
    await mode(made, 'bypass');
    await create.click();
    await expect(made).toHaveCount(0, { timeout: 60_000 });
    const created = (await list()).find(a => !known.includes(a.id));
    const id = created?.id ?? '';
    const createdReached = await comes(() => messagesOf(id).length > 0);
    await comes(() => sessions().some(s => s.agent === id), 15_000);
    await stepShot(page, '06-created');
    keep({ createWords, created: await runs(id), createdMessages: messagesOf(id), createdSessions: sessions().filter(s => s.agent === id) });
    expect.soft(createWords ?? '', '4: in the app\'s words').toContain(AUTO_REFUSED);
    expect.soft(afterRefusal, '4: and no agent is made').toEqual(known);
    expect.soft(await runs(id), '5: it is on the server').toEqual({ name: 'Made here', provider: 'claude', model: MODEL, permissionMode: 'bypass', endpointId: EP });
    expect.soft(createdReached, '5: it starts there').toBe(true);
    expect.soft(sessions().filter(s => s.agent === id).map(s => s.answer), '5: and is answered').toContain(`SERVER-OK ${marker}`);

    // 8. Another program's agent, in auto on the server, moved to Claude Code: it leaves the server, then goes back to it.
    await openEdit(MOVED);
    await edit.getByRole('button', { name: 'What it runs', exact: true }).click();
    await page.locator('[role="option"][data-value="claude"]').click({ timeout: 15_000 });
    await showsMode(edit, 'auto', '8: Claude Code on its own models keeps auto');
    await pickServerModel(edit);
    await showsMode(edit, 'manual', '8: on the server it shows manual');
    await modelOf(edit).click();
    await ownModel.click({ timeout: 15_000 });
    await showsMode(edit, 'manual', '8: back on one of Claude\'s own models, the mode shown stays');
    await pickServerModel(edit);
    await stepShot(page, '07-moved-to-claude');
    await save();
    const movedSaved = await saved();
    const moved = await runs(MOVED);
    keep({ movedSaved, moved });
    expect.soft(movedSaved, '8: the move is saved at the first try').toBe(true);
    expect.soft(moved, '8: on the server, in the mode shown').toEqual({ name: 'Moved', provider: 'claude', model: MODEL, permissionMode: 'normal', endpointId: EP });

    expect.soft(server.hits.filter(h => !h.ownKey), 'the server only ever saw its own key').toEqual([]);
    expect.soft(pageErrors, '7: uncaught errors in the page').toEqual([]);
  } finally {
    keep({ pageErrors, serverSaw: server.hits });
    if (fs.existsSync(sessionLog)) fs.copyFileSync(sessionLog, test.info().outputPath('sessions.jsonl'));
    await app?.close().catch(() => undefined);
    await server.close();
    await removeHome(home);
  }
});
