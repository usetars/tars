import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';
import { execFileSync } from 'child_process';
import { launchSandboxed, markWhatsNewSeen, recordValues, removeHome, stepShot } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';
import { LATEST_RELEASE, WHATS_NEW_STORAGE_KEY } from '@/data/changelog';

/**
 * What the model of a real Claude Code, a real Codex and a real Qwen Code is told with the first message their owner
 * types, or the task it is started with (BAC-1048, BAC-1054): the first request of each, as it leaves the CLI, read on a
 * server of this file.
 *
 * The real app on a sandbox HOME, two projects, each with an orchestrator, a worker and ten teammates, and 300 memory
 * notes (750 KB). Each agent is started from the window with no task, then a person types in its terminal, keys and all,
 * twice. In a third project, each CLI is started with a task: once from the window, once by a delegation (run-task). No
 * account, no real key, no network: the server answers "ok" to the three APIs.
 *
 * The ways it fails, written before the run:
 * 1. The first request does not hold the agent's role whole, each of its teammates, or the delivery rules whole.
 *    Claude Code: they are in a file, behind `<persisted-output>`. Codex and Qwen Code: nothing gave them.
 * 2. The start text is over what the CLI lets through: 10,000 characters for Claude Code's hook.
 * 3. What the person typed is not in that request, or is not what opens their message.
 * 4. The conversation holds the start text twice: with the second message again (Codex), or from the hook and in the
 *    first message too (Qwen Code, 22/12).
 * 5. Started with a task, from the window or by a delegation, it holds the start text twice (Claude Code, Codex), or not
 *    at all. Qwen Code has it twice there, in the command and from its hook, a known defect kept on purpose (BAC-1079):
 *    with one copy only, a first task lost on its way took the role and the rules with it (the Audit on #1014).
 * 6. A conversation Qwen Code begins later in the same terminal (/clear) starts without it, started with a task or not.
 * 7. Codex, Qwen Code and Kilo, which read no file of Tars's own folder, are not told above their role to read the one it has,
 *    by a path that is there; or Claude Code, which reads it, is. On a home Tars never ran in, and on one 2.1.1 left.
 * The artefact: values.json (each text's length, what it holds), requests/<agent>.json (each first request, whole),
 * screenshots, app.log. Live, macOS and Linux; a CLI not named is left out, and values.json says which ran:
 *   E2E_LIVE=1 E2E_CLAUDE=<claude> TARS_HARNESS_CODEX=<codex> E2E_QWEN=<qwen> E2E_KILO=<kilo> npx playwright test e2e/start-context-real-clis.live.spec.ts
 */

const KEY = `sk-ant-api03-e2e-live-${'0'.repeat(80)}-AAAAAAAA`;
const MODEL = 'stand-in-coder';
const DIST = path.resolve('electron', 'dist');
const BINS: Record<string, string> = { claude: process.env.E2E_CLAUDE ?? '', codex: process.env.TARS_HARNESS_CODEX ?? '', 'qwen-code': process.env.E2E_QWEN ?? '', kilo: process.env.E2E_KILO ?? '' };
/** Claude Code's cap on what one hook says; the others' texts are messages, which none of them caps near this. */
const HOOK_CAP = 10_000;

const DELIVERY: Record<string, string[]> = {
  worker: [
    'You deliver a change on its own branch, in its own worktree (worktree_new), as a pull request into the default branch: you never merge it, and never commit or push to the default branch.',
    'QA, then the Audit, gate it before it is merged, CI green too; once it is merged, its worktree goes (worktree_remove).',
    'As QA or the Audit you gate: a verdict first (MERGE or FIX FIRST), in the reports folder, never over an earlier one, and you report defects, never patch them.',
  ],
  orchestrator: [
    "Every change goes through the gate loop: each piece on its own branch, the worker delivers a pull request and never merges it, QA's verdict, then the Audit's, CI green (gh pr checks), and only then you merge, or the user does if they said so.",
    'A red gate goes back to the worker; once it is merged, its worktree goes (worktree_remove).',
  ],
};

type Hit = { url: string; body: Record<string, unknown> & { tools?: unknown[] }; raw: string };
type Api = { electronAPI: { agent: { start(p: { id: string; prompt: string }): Promise<unknown>; stop(id: string): Promise<unknown> } } };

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
      const stream = body.stream === true;
      const open = () => res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const send = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      const id = `r${hits.length}`;
      if (url.endsWith('/messages')) {
        const message = { id, type: 'message', role: 'assistant', model: body.model, content: [] as unknown[], stop_reason: null as string | null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } };
        if (!stream) { json({ ...message, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }); return; }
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
        if (!stream) { json({ ...base, object: 'chat.completion', usage, choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }); return; }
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

/** Every text a request holds. */
function textsOf(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  return value && typeof value === 'object' ? Object.values(value).flatMap(textsOf) : [];
}

for (const from of ['a new install', 'an update from 2.1.1']) test(`the first message typed into a real claude, codex and qwen, or the task it starts with, reaches the model with the role, the team and the delivery rules whole (${from})`, async () => {
  test.skip(process.env.E2E_LIVE !== '1', 'live: E2E_LIVE=1');
  test.skip(process.platform === 'win32', 'macOS and Linux');
  const present = Object.entries(BINS).filter(([, bin]) => bin && fs.existsSync(bin)).map(([cli]) => cli);
  test.skip(!present.length, 'no CLI named: E2E_CLAUDE, TARS_HARNESS_CODEX, E2E_QWEN, E2E_KILO');
  test.setTimeout(18 * 60_000);

  const out = test.info().outputPath();
  fs.mkdirSync(path.join(out, 'requests'), { recursive: true });
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tars-start-context-')));
  const dir = path.join(home, '.tars');
  const [alpha, beta, gamma] = ['alpha', 'beta', 'gamma'].map(name => path.join(home, 'projects', name));
  for (const d of [alpha, beta, gamma, dir, path.join(home, '.claude'), path.join(home, '.codex')]) fs.mkdirSync(d, { recursive: true });
  for (const p of [alpha, beta, gamma]) {
    execFileSync('git', ['init', '-q', p]);
    const memory = path.join(home, '.claude', 'projects', p.replace(/[^a-zA-Z0-9]/g, '-'), 'memory');
    fs.mkdirSync(memory, { recursive: true });
    fs.writeFileSync(path.join(memory, 'MEMORY.md'), '# Index\n- one line of the index\n');
    for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(memory, `note_${String(i).padStart(3, '0')}.md`), `NOTE-${i} `.padEnd(2500, 'x'));
  }

  // What a 2.1.1 leaves in Tars's folder, beside the agents and settings below: its instructions, under its one name.
  // And an AGENTS.md of the user's own, which is not Tars's rules.
  if (from !== 'a new install') {
    fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '# Tars Agent Instructions\n\nThe text of 2.1.1.\n');
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# Notes of my own\n\nNot the rules of Tars.\n');
  }
  const server = await recorder();
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ skipDangerousModePermissionPrompt: true }));
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({
    numStartups: 5, installMethod: 'npm', autoUpdates: false, hasCompletedOnboarding: true, bypassPermissionsModeAccepted: true,
    lastOnboardingVersion: '9.9.9', lastReleaseNotesSeen: '9.9.9', customApiKeyResponses: { approved: [KEY.slice(-20)], rejected: [] }, projects: {},
  }));
  fs.writeFileSync(path.join(home, '.codex', 'config.toml'), [`model = "${MODEL}"`, 'model_provider = "stand-in"', 'check_for_update_on_startup = false', '', '[model_providers.stand-in]', 'name = "Stand-in"', `base_url = "${server.url}/v1"`, 'wire_api = "responses"', ''].join('\n'));

  const at = { createdAt: '2026-12-22T08:00:00.000Z', lastActivity: '2026-12-22T08:00:00.000Z' };
  const agent = (id: string, name: string, projectPath: string, more: Record<string, unknown> = {}) => ({ id, name, character: 'robot', status: 'idle', provider: 'claude', role: 'worker', permissionMode: 'bypass', projectPath, skills: [], traces: false, ...at, ...more });
  const roleOf = (who: string) => `ROLE-OF-${who} starts here. ${'You keep the parser and its tests, and you say what you changed in plain words. '.repeat(10)}The role of ${who} ends here.`;
  /** The agents typed into: which CLI, which role, in which project. */
  const typed = [
    { id: 'aaaa1111-0000-4000-8000-000000001048', name: 'Alma', cli: 'claude', role: 'worker', project: alpha },
    { id: 'aaaa2222-0000-4000-8000-000000001048', name: 'Aldo', cli: 'codex', role: 'orchestrator', project: alpha },
    { id: 'bbbb1111-0000-4000-8000-000000001054', name: 'Bela', cli: 'codex', role: 'worker', project: beta },
    { id: 'bbbb2222-0000-4000-8000-000000001054', name: 'Bruno', cli: 'claude', role: 'orchestrator', project: beta },
    { id: 'bbbb3333-0000-4000-8000-000000001054', name: 'Berta', cli: 'qwen-code', role: 'worker', project: beta },
    { id: 'bbbb4444-0000-4000-8000-000000001054', name: 'Basil', cli: 'kilo', role: 'worker', project: beta },
  ];
  /** The agents started with a task: from the window, or by a delegation of Lead's. */
  const tasked = [
    { id: 'dddd1111-0000-4000-8000-000000001048', name: 'Gina', cli: 'claude', by: 'window' },
    { id: 'dddd2222-0000-4000-8000-000000001048', name: 'Gus', cli: 'codex', by: 'window' },
    { id: 'dddd3333-0000-4000-8000-000000001048', name: 'Gwen', cli: 'qwen-code', by: 'window' },
    { id: 'eeee1111-0000-4000-8000-000000001048', name: 'Hana', cli: 'claude', by: 'delegation' },
    { id: 'eeee2222-0000-4000-8000-000000001048', name: 'Hugo', cli: 'codex', by: 'delegation' },
    { id: 'eeee3333-0000-4000-8000-000000001048', name: 'Hope', cli: 'qwen-code', by: 'delegation' },
  ].map(t => ({ ...t, role: 'worker', project: gamma }));
  const lead = agent('ffff1111-0000-4000-8000-000000001048', 'Lead', gamma, { role: 'orchestrator' });
  const crew = [alpha, beta].flatMap((p, n) => Array.from({ length: 10 }, (_, i) => agent(`cccc${n}000-0000-4000-8000-0000000000${String(i).padStart(2, '0')}`, `Teammate ${n}-${i}`, p)));
  const all = [
    ...[...typed, ...tasked].map(t => agent(t.id, t.name, t.project, {
      role: t.role, provider: t.cli, savedPrompt: roleOf(t.name), ...(BINS[t.cli] ? { cliPath: BINS[t.cli] } : {}),
      ...(t.cli === 'qwen-code' || t.cli === 'kilo' ? { endpointId: 'ep-0c1048', model: MODEL } : {}),
    })),
    ...crew,
    lead,
  ];
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify(all, null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([alpha, beta, gamma]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({
    autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9',
    cliPaths: { claude: BINS.claude, codex: BINS.codex, qwencode: BINS['qwen-code'], kilo: BINS.kilo, additionalPaths: present.map(c => path.dirname(BINS[c])) },
    inferenceEndpoints: [{ id: 'ep-0c1048', name: 'Stand-in', baseUrl: `${server.url}/v1`, models: [MODEL], approved: true, approvedBaseUrl: `${server.url}/v1`, holdMaxSeconds: 30, extraHeaders: {}, approvedExtraHeaders: {} }],
  }, null, 2));

  const versions = Object.fromEntries(present.map(c => [c, execFileSync(BINS[c], ['--version'], { encoding: 'utf8', timeout: 60_000 }).trim()]));
  const values: Record<string, unknown> = { from, versions, hookCap: HOOK_CAP, agents: {} };
  const noProxy = Object.fromEntries(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'].flatMap(name => [[name, ''], [name.toLowerCase(), '']]));
  let app: ElectronApplication | undefined;
  try {
    app = await launchSandboxed(electron, home, {
      env: {
        NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(32048), DOROTHY_E2E: '1', CODEX_HOME: path.join(home, '.codex'),
        ANTHROPIC_BASE_URL: server.url, ANTHROPIC_API_KEY: KEY, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', ...noProxy,
      },
    });
    const opened = app;
    for (const from of [opened.process().stdout, opened.process().stderr]) from?.on('data', d => fs.appendFileSync(path.join(out, 'app.log'), d));
    const page: Page = await opened.firstWindow();
    await page.setViewportSize({ width: 1600, height: 1000 }).catch(() => {});
    await markWhatsNewSeen(page, WHATS_NEW_STORAGE_KEY, String(LATEST_RELEASE.id));
    await page.goto(`${DEV_URL}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window as unknown as Partial<Api>).electronAPI, null, { timeout: 120_000 });
    const screen = (id: string) => opened.evaluate((_e, { dist, id }) => {
      const req = process.mainModule!.require;
      const a = (req(`${dist}/core/agent-manager.js`).agents as Map<string, { ptyId?: string }>).get(id);
      const pty = a?.ptyId ? (req(`${dist}/core/pty-manager.js`).ptyProcesses as Map<string, unknown>).get(a.ptyId) : undefined;
      return ((req(`${dist}/core/terminal-mirror.js`).terminalText(pty) ?? []) as string[]).filter(l => l.trim()).join('\n');
    }, { dist: DIST, id });

    /** The turn's own request: the CLIs ask for a title or a summary too, with no tools. */
    const requestWith = (words: string) => server.hits.find(h => (h.body.tools?.length ?? 0) > 0 && h.raw.includes(words));
    const timesTold = (name: string, hit?: Hit) => (hit ? textsOf(hit.body).join('\n').split(`ROLE-OF-${name} starts here.`).length - 1 : null);
    /** What the agent's first request holds of its start text, recorded and checked (1, 2, 4, 5). */
    const readFirst = (who: { id: string; name: string; cli: string; role: string; project: string }, hit: Hit, said: Record<string, unknown>, withTask = false) => {
      fs.writeFileSync(path.join(out, 'requests', `${who.name}-${who.cli}-${who.role}.json`), JSON.stringify(hit.body, null, 1));
      const texts = textsOf(hit.body);
      // From Tars's SessionStart hook for Claude Code, and Qwen Code with no task; the others in their command or with
      // their first message.
      const byHook = who.cli === 'claude' || (who.cli === 'qwen-code' && !withTask);
      const opening = byHook ? '# Tars agent identity' : '[Tars: you are agent "';
      const holder = texts.find(t => t.includes(opening)) ?? '';
      // Claude Code puts a block of its own (its environment) after what the hook said.
      const start = holder.slice(Math.max(0, holder.indexOf(opening))).split(/\n\n# Environment\nYou have been invoked|\n<\/system-reminder>|\n?<\/qwen:session-start-context>/)[0];
      const mates = all.filter(a => a.projectPath === who.project && a.id !== who.id);
      const rules = path.join(dir, 'CLAUDE.md');
      const toldAt = start.indexOf(`Tars's working rules are in ${rules}: read it before you start.`);
      Object.assign(said, { rulesFile: path.relative(home, rules), toldToReadIt: toldAt >= 0, aboveItsRole: toldAt >= 0 && toldAt < start.indexOf('## Your role') });
      const missing = {
        role: start.includes(roleOf(who.name)) ? [] : ['the role'],
        team: mates.filter(m => !start.includes(`"${m.name}" (id: ${m.id})`)).map(m => m.name),
        delivery: DELIVERY[who.role].filter(rule => !start.includes(rule)),
        guide: start.includes('tars_guide gives the details') ? [] : ['the pointer to tars_guide'],
      };
      const persisted = who.cli === 'claude' && texts.some(t => t.includes('<persisted-output>') && t.includes('# Tars agent identity'));
      Object.assign(said, { start: { characters: start.length, bytes: Buffer.byteLength(start), limit: who.cli === 'claude' ? HOOK_CAP : null }, teammates: mates.length, missing, timesInTheFirstRequest: timesTold(who.name, hit), persistedToAFile: persisted, requestBytes: Buffer.byteLength(hit.raw) });
      recordValues(values);
      expect.soft(missing, `1: ${who.name} (${who.cli}, ${who.role}), what its first request lacks`).toEqual({ role: [], team: [], delivery: [], guide: [] });
      expect.soft(said.timesInTheFirstRequest, `4, 5: ${who.name} (${who.cli}), its role in its first request`).toBe(who.cli === 'qwen-code' && withTask ? 2 : 1); // BAC-1079
      expect.soft(said.aboveItsRole, `7: ${who.name} (${who.cli}), told above its role to read ${said.rulesFile}`).toBe(who.cli !== 'claude');
      if (who.cli === 'claude') {
        expect.soft(persisted, `1: ${who.name}, put in a file`).toBe(false);
        expect.soft(start.length, `2: ${who.name}, what its hook said`).toBeLessThanOrEqual(HOOK_CAP);
      }
      return holder;
    };

    for (const who of typed.filter(t => present.includes(t.cli))) {
      const said: Record<string, unknown> = { cli: who.cli, role: who.role };
      (values.agents as Record<string, unknown>)[who.name] = said;
      await page.evaluate(id => { void (window as unknown as Api).electronAPI.agent.start({ id, prompt: '' }); }, who.id);
      // Up, as a person sees it: a screen that has been the same for 4 seconds.
      let shown = '';
      let since = Date.now();
      for (const end = Date.now() + 90_000; Date.now() < end && !(shown.split('\n').length > 3 && Date.now() - since > 4000);) {
        const now = await screen(who.id);
        if (now !== shown) { shown = now; since = Date.now(); }
        await page.waitForTimeout(300);
      }
      const panel = page.locator(`[data-agent-panel="${who.id}"]`);
      // The Dashboard shows one project at a time, and a click on the tab already open closes it.
      if (!await panel.count()) await page.getByText(path.basename(who.project), { exact: true }).first().click();
      await panel.scrollIntoViewIfNeeded();
      const types = async (words: string) => {
        await panel.locator('.xterm-screen').click();
        await page.keyboard.type(words, { delay: 25 });
        await page.waitForTimeout(600);
        await page.keyboard.press('Enter');
      };
      const first = `hello ${who.name}, are you there?`;
      await types(first);
      await expect.poll(() => !!requestWith(first), { timeout: 60_000, message: `${who.name} (${who.cli}): the first message reaches the model` }).toBe(true).catch(() => {});
      said.screen = (await screen(who.id)).split('\n').slice(-14);
      await stepShot(page, `${who.name}-${who.cli}`);
      const hit = requestWith(first);
      recordValues(values);
      expect.soft(!!hit, `${who.name} (${who.cli}): the first message reaches the model`).toBe(true);
      if (!hit) continue;
      const holder = readFirst(who, hit, said);
      if (who.cli === 'codex') expect.soft(holder.startsWith(first), `3: ${who.name}, the person's words open their message`).toBe(true);

      // The second message, once the first is answered.
      await page.waitForTimeout(3000);
      const second = `and now, ${who.name}?`;
      await types(second);
      await expect.poll(() => !!requestWith(second), { timeout: 60_000, message: `${who.name}: the second message reaches the model` }).toBe(true).catch(() => {});
      const next = requestWith(second);
      said.timesInTheSecondRequest = timesTold(who.name, next);
      recordValues(values);
      expect.soft(said.timesInTheSecondRequest, `4: ${who.name}, its role in the conversation after the second message`).toBe(1);
      if (who.cli !== 'qwen-code') continue;

      // A new conversation in the same terminal: its hook speaks.
      await page.waitForTimeout(3000);
      await types('/clear');
      await page.waitForTimeout(5000);
      const third = `once more, ${who.name}, from the start?`;
      await types(third);
      await expect.poll(() => !!requestWith(third), { timeout: 60_000, message: `${who.name}: the message after /clear reaches the model` }).toBe(true).catch(() => {});
      said.timesAfterClear = timesTold(who.name, requestWith(third));
      said.screenAfterClear = (await screen(who.id)).split('\n').slice(-14);
      recordValues(values);
      expect.soft(said.timesAfterClear, `6: ${who.name}, its role in the conversation begun by /clear`).toBe(1);
    }

    const token = await opened.evaluate((_e, { dist, id }) => process.mainModule!.require(`${dist}/core/agent-tokens.js`).mintAgentToken(id) as string, { dist: DIST, id: lead.id });
    for (const who of from === 'a new install' ? tasked.filter(t => present.includes(t.cli)) : []) {
      const said: Record<string, unknown> = { cli: who.cli, role: who.role, startedBy: who.by };
      (values.agents as Record<string, unknown>)[who.name] = said;
      const words = `a task for ${who.name}: answer ok`;
      if (who.by === 'window') await page.evaluate(({ id, prompt }) => { void (window as unknown as Api).electronAPI.agent.start({ id, prompt }); }, { id: who.id, prompt: words });
      else {
        const answer = await fetch(`http://127.0.0.1:${apiPort(32048)}/api/agents/${who.id}/run-task`, {
          method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ task: words, answer: 'started' }),
        });
        said.handed = { status: answer.status, body: await answer.json().catch(() => null) };
      }
      await expect.poll(() => !!requestWith(words), { timeout: 90_000, message: `${who.name} (${who.cli}): its task reaches the model` }).toBe(true).catch(() => {});
      said.screen = (await screen(who.id)).split('\n').slice(-14);
      const hit = requestWith(words);
      recordValues(values);
      expect.soft(!!hit, `${who.name} (${who.cli}): its task reaches the model`).toBe(true);
      if (hit) readFirst(who, hit, said, true);
      await page.evaluate(id => (window as unknown as Api).electronAPI.agent.stop(id), who.id).catch(() => {});
    }
  } finally {
    recordValues(values);
    await app?.close().catch(() => {});
    server.close();
    await removeHome(home);
  }
});
