import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';
import { execFileSync } from 'child_process';
import { RESUMED_FROM_A_NEW_FOLDER } from '@/lib/conversations-follow';
import { cliName } from '@/lib/clis';
import { launchSandboxed, recordValues, removeHome, stepShot } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * Whether a conversation goes on once its project's folder was moved and found again, for each real CLI that runs with no
 * account: the measure behind "conversations will follow" (src/lib/conversations-follow.ts), which names only the CLIs
 * it was seen on.
 *
 * The real app on a sandbox HOME, one project, one agent for each CLI, all on an inference endpoint of this file: it
 * keeps each request whole and answers "ok". No account, no real key, no network. Each agent is given FIRST-<cli>, the
 * folder is renamed while they rest, "Use this folder" is pressed, then each is given SECOND-<cli>. A conversation
 * followed when the request that carries SECOND carries FIRST too: what the model is told, not what a file says.
 *
 * How it can fail, written before the run:
 * 1. a CLI said to follow began a new conversation, or stopped at a question (which folder to work in, a copy or not)
 *    that nobody answers in an agent's terminal;
 * 2. it goes on, but works in the folder that is gone;
 * 3. Qwen Code, which takes no session begun in another folder, does not start at all;
 * 4. the window names a CLI this run did not see follow.
 * The artefact: values.json (each CLI's version, both requests' marks, its folder, its last rows), requests/, a
 * screenshot, app.log. Live, macOS and Linux; a CLI not named is left out, and values.json says which ran:
 *   E2E_LIVE=1 E2E_CLAUDE=<claude> TARS_HARNESS_CODEX=<codex> E2E_OPENCODE=<opencode> E2E_KILO=<kilo> E2E_QWEN=<qwen> E2E_PI=<pi> npx playwright test e2e/locate-the-folder-real-clis.live.spec.ts --retries=0
 */

const MODEL = 'stand-in-coder';
const DIST = path.resolve('electron', 'dist');
/** `follows`: what each CLI's public code or documentation says, which this run confirms or not. */
const CLIS: Record<string, { bin: string; pathKey: string; follows: boolean }> = {
  claude: { bin: process.env.E2E_CLAUDE ?? '', pathKey: 'claude', follows: true },
  codex: { bin: process.env.TARS_HARNESS_CODEX ?? '', pathKey: 'codex', follows: true },
  opencode: { bin: process.env.E2E_OPENCODE ?? '', pathKey: 'opencode', follows: true },
  kilo: { bin: process.env.E2E_KILO ?? '', pathKey: 'kilo', follows: true },
  pi: { bin: process.env.E2E_PI ?? '', pathKey: 'pi', follows: true },
  'qwen-code': { bin: process.env.E2E_QWEN ?? '', pathKey: 'qwencode', follows: false },
};

type Hit = { url: string; body: Record<string, unknown> & { tools?: unknown[] }; raw: string };

/** The Messages API, the Responses API and chat completions, each answering "ok"; every request is kept whole. */
async function recorder() {
  const hits: Hit[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const url = (req.url ?? '').split('?')[0];
      const json = (body: unknown) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (req.method === 'GET') { json({ object: 'list', data: [{ id: MODEL, object: 'model', owned_by: 'stand-in' }] }); return; }
      if (url.endsWith('/count_tokens')) { json({ input_tokens: 10 }); return; }
      const raw = Buffer.concat(chunks).toString();
      let body: Hit['body'] = {};
      try { body = JSON.parse(raw || '{}'); } catch { /* not JSON */ }
      hits.push({ url, body, raw });
      const id = `r${hits.length}`;
      const open = () => res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const send = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      if (url.endsWith('/messages')) {
        const message = { id, type: 'message', role: 'assistant', model: body.model, content: [] as unknown[], stop_reason: null as string | null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } };
        if (body.stream !== true) { json({ ...message, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }); return; }
        open();
        send('message_start', { message });
        send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
        send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'ok' } });
        send('content_block_stop', { index: 0 });
        send('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } });
        send('message_stop', {});
      } else if (url.endsWith('/responses')) {
        const item = { type: 'message', id: `m${id}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok', annotations: [] }] };
        const usage = { input_tokens: 10, output_tokens: 1, total_tokens: 11, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } };
        const response = { id, object: 'response', created_at: Math.floor(Date.now() / 1000), model: body.model, status: 'completed', output: [item], usage };
        open();
        send('response.created', { response: { ...response, status: 'in_progress', output: [] } });
        send('response.output_item.added', { output_index: 0, item: { ...item, status: 'in_progress', content: [] } });
        send('response.output_text.delta', { output_index: 0, item_id: item.id, content_index: 0, delta: 'ok' });
        send('response.output_item.done', { output_index: 0, item });
        send('response.completed', { response });
      } else {
        const base = { id, created: Math.floor(Date.now() / 1000), model: MODEL };
        const usage = { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 };
        if (body.stream !== true) { json({ ...base, object: 'chat.completion', usage, choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }); return; }
        open();
        for (const more of [{ choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }] }, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }, { choices: [], usage }]) {
          res.write(`data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', ...more })}\n\n`);
        }
        res.write('data: [DONE]\n\n');
      }
      res.end();
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  return { hits, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => { server.closeAllConnections(); server.close(); } };
}

test('a conversation of each real CLI goes on from the folder its project was found in, or is not said to', async () => {
  test.skip(process.env.E2E_LIVE !== '1', 'live: E2E_LIVE=1');
  test.skip(process.platform === 'win32', 'macOS and Linux: a folder a CLI works in cannot be renamed on Windows');
  const present = Object.keys(CLIS).filter(cli => CLIS[cli].bin && fs.existsSync(CLIS[cli].bin));
  test.skip(!present.length, 'no CLI named: E2E_CLAUDE, TARS_HARNESS_CODEX, E2E_OPENCODE, E2E_KILO, E2E_PI, E2E_QWEN');
  test.setTimeout(20 * 60_000);

  const out = test.info().outputPath();
  fs.mkdirSync(path.join(out, 'requests'), { recursive: true });
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tars-locate-real-')));
  const dir = path.join(home, '.tars');
  const [was, now] = [path.join(home, 'projects', 'atlas-demo'), path.join(home, 'code', 'Atlas Demo')];
  for (const d of [was, path.dirname(now), dir, path.join(home, '.claude'), path.join(home, '.codex')]) fs.mkdirSync(d, { recursive: true });
  execFileSync('git', ['init', '-q', was]);
  const server = await recorder();
  const write = (file: string, held: unknown) => fs.writeFileSync(file, JSON.stringify(held, null, 2));
  write(path.join(home, '.claude', 'settings.json'), { skipDangerousModePermissionPrompt: true });
  write(path.join(home, '.claude.json'), { numStartups: 5, autoUpdates: false, hasCompletedOnboarding: true, bypassPermissionsModeAccepted: true, lastOnboardingVersion: '9.9.9', lastReleaseNotesSeen: '9.9.9', projects: {} });
  fs.writeFileSync(path.join(home, '.codex', 'config.toml'), 'check_for_update_on_startup = false\n');
  const at = '2026-12-22T08:00:00.000Z';
  write(path.join(dir, 'agents.json'), present.map(cli => ({
    id: cli, name: cliName(cli), character: 'robot', provider: cli, cliPath: CLIS[cli].bin, endpointId: 'ep-locate', model: MODEL, status: 'idle', role: 'worker',
    permissionMode: 'bypass', projectPath: was, skills: [], traces: false, createdAt: at, lastActivity: at,
  })));
  write(path.join(dir, 'projects.json'), [was]);
  write(path.join(dir, 'hermes-connection.json'), { mode: 'local', localPort: 9, authMode: 'token' });
  write(path.join(dir, 'app-settings.json'), {
    autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9',
    cliPaths: { ...Object.fromEntries(present.map(cli => [CLIS[cli].pathKey, CLIS[cli].bin])), additionalPaths: present.map(cli => path.dirname(CLIS[cli].bin)) },
    inferenceEndpoints: [{ id: 'ep-locate', name: 'Stand-in', baseUrl: `${server.url}/v1`, models: [MODEL], approved: true, approvedBaseUrl: `${server.url}/v1`, holdMaxSeconds: 30, extraHeaders: {}, approvedExtraHeaders: {} }],
  });

  type Seen = { version: string; firstReached?: boolean; session?: string; secondReached?: boolean; followed?: boolean; folder?: string; sessionAfter?: string; screen?: string[] };
  const clis: Record<string, Seen> = Object.fromEntries(present.map(cli => [cli, { version: execFileSync(CLIS[cli].bin, ['--version'], { encoding: 'utf8', timeout: 60_000, env: { ...process.env, HOME: home } }).trim() }]));
  const values: Record<string, unknown> = { clis, notRun: Object.keys(CLIS).filter(cli => !present.includes(cli)), says: RESUMED_FROM_A_NEW_FOLDER };
  const noProxy = Object.fromEntries(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'].flatMap(name => [[name, ''], [name.toLowerCase(), '']]));
  let app: ElectronApplication | undefined;
  try {
    app = await launchSandboxed(electron, home, {
      env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(32179), DOROTHY_E2E: '1', CODEX_HOME: path.join(home, '.codex'), DISABLE_AUTOUPDATER: '1', ...noProxy },
    });
    const opened = app;
    for (const from of [opened.process().stdout, opened.process().stderr]) from?.on('data', d => fs.appendFileSync(path.join(out, 'app.log'), d));
    const page = await opened.firstWindow();
    await page.setViewportSize({ width: 1600, height: 1000 });
    await page.goto(`${DEV_URL}/project?path=${encodeURIComponent(was)}`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!window.electronAPI, null, { timeout: 120_000 });
    const get = (id: string) => page.evaluate(i => window.electronAPI!.agent.get(i), id);
    /** Its last rows, and the folder its terminal was opened in. */
    const terminal = (id: string) => opened.evaluate((_e, { dist, id }) => {
      const req = process.mainModule!.require;
      const a = (req(`${dist}/core/agent-manager.js`).agents as Map<string, { ptyId?: string; ptyCwd?: string }>).get(id);
      const pty = a?.ptyId ? (req(`${dist}/core/pty-manager.js`).ptyProcesses as Map<string, unknown>).get(a.ptyId) : undefined;
      return { folder: a?.ptyCwd, rows: ((req(`${dist}/core/terminal-mirror.js`).terminalText(pty) ?? []) as string[]).filter(l => l.trim()).slice(-14) };
    }, { dist: DIST, id });
    /** The turn's own request: the CLIs ask for a title or a summary too, with no tools. */
    const requestWith = (words: string) => server.hits.find(h => (h.body.tools?.length ?? 0) > 0 && h.raw.includes(words));
    const reached = (words: string) => expect.poll(() => !!requestWith(words), { timeout: 120_000 }).toBe(true).then(() => true, () => false);
    const atRest = (id: string) => expect.poll(async () => { const a = await get(id); return /^(idle|completed|waiting)$/.test(a?.status ?? '') && !!a?.cliRunning; }, { timeout: 120_000 }).toBe(true).then(() => true, () => false);

    for (const cli of present) {
      await page.evaluate(id => { void window.electronAPI!.agent.start({ id, prompt: `Remember the word FIRST-${id}, and answer ok.` }); }, cli);
      clis[cli].firstReached = await reached(`FIRST-${cli}`);
      await atRest(cli);
      clis[cli].session = (await get(cli))?.currentSessionId;
      recordValues(values);
      expect.soft(clis[cli].firstReached, `${cli}: its first task reaches the model`).toBe(true);
    }

    // The user moves the folder, and shows where it is.
    fs.renameSync(was, now);
    const missing = page.locator('[data-project-missing]');
    await expect(missing).toBeVisible({ timeout: 60_000 });
    await opened.evaluate(({ dialog }, picked) => { dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [picked] })) as never; }, now);
    await missing.getByRole('button', { name: 'Locate the folder', exact: true }).click();
    await page.getByRole('button', { name: 'Use this folder', exact: true }).click();
    const moved = page.locator('[data-project-moved]');
    await expect(moved.or(missing.getByText('Not moved:'))).toBeVisible({ timeout: 120_000 });
    values.said = (await moved.or(missing).first().innerText()).replace(/\s+/g, ' ');
    await stepShot(page, 'moved');
    recordValues(values);
    await expect(moved).toBeVisible();

    for (const cli of present) {
      const seen = clis[cli];
      await atRest(cli);
      await page.evaluate(id => { void window.electronAPI!.agent.sendInput({ id, input: `Answer ok to SECOND-${id}.\r` }); }, cli);
      seen.secondReached = await reached(`SECOND-${cli}`);
      const hit = requestWith(`SECOND-${cli}`);
      if (hit) fs.writeFileSync(path.join(out, 'requests', `${cli}.json`), JSON.stringify(hit.body, null, 1));
      const { folder, rows } = await terminal(cli);
      Object.assign(seen, { followed: !!hit?.raw.includes(`FIRST-${cli}`), folder: folder && path.relative(home, folder), sessionAfter: (await get(cli))?.currentSessionId, screen: rows });
      recordValues(values);
      expect.soft(seen.secondReached, `3: ${cli} works after the move`).toBe(true);
      expect.soft(seen.followed, `1: ${cli} (${seen.version}) goes on with its conversation`).toBe(CLIS[cli].follows);
      expect.soft(folder, `2: ${cli} works where the project is`).toBe(now);
    }
    // 4. What the window says, against what was seen.
    expect(RESUMED_FROM_A_NEW_FOLDER.filter(cli => present.includes(cli) && !clis[cli].followed)).toEqual([]);
  } finally {
    recordValues(values);
    await app?.close().catch(() => { /* gone */ });
    server.close();
    await removeHome(home);
  }
});
