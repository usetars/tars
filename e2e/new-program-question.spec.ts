import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { answerNewPrograms, launchSandboxed, newProgramsAsked, recordValues, removeHome, stepShot, writeNodeCli } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * Tars asks before it saves a program it has never been told to run (2.1.3), and never during the agents' normal work.
 *
 * The real app on a throwaway home: two agents on a stand-in `claude`, whose path is in the settings, and one tool
 * server in ~/.claude/mcp.json. The system's dialog is stood in for from the main process, and answers Cancel.
 *
 * 1. NORMAL WORK ASKS NOTHING. Both agents started; the settings saved again as they are; the server saved again and
 *    renamed; an agent renamed and saved with its own program; that program updated (its file replaced) and its agent
 *    stopped and started; an agent put to sleep and woken by a key; Tars quit and opened again, its agent started, the
 *    settings and the server saved again. Not one question, and each of them went through.
 * 2. A NEW PROGRAM ASKS. A path set in the settings: Allow saves it, on Tars's window, the path whole in the question,
 *    and it is not asked about again, after a restart either. A second one: Cancel, nothing of that save is written. A
 *    third at once: refused with no second question. And of Claude Code's settings, the window writes
 *    includeCoAuthoredBy and nothing else.
 *
 * Red on 2.1.2 (361704db4f): 2, the paths are saved with no question. 1 is red with `isKnown` answering false.
 * The artefact: values.json (each answer, what was asked, the files), the screenshots, the trace with E2E_TRACE=on.
 * Reproduce: npx playwright test e2e/new-program-question.spec.ts
 */

type Answer = { success: boolean; error?: string };
type Agent = { id: string; name?: string; status: string; cliRunning?: boolean; currentSessionId?: string };
type Server = { name: string; command: string; args: string[]; env: Record<string, string> };
type Settings = { cliPaths?: Record<string, unknown>; [key: string]: unknown };
type Api = { electronAPI: {
  agent: {
    start(p: { id: string; prompt: string }): Promise<unknown>;
    stop(id: string): Promise<unknown>;
    list(): Promise<Agent[]>;
    update(p: { id: string; name?: string; cliPath?: string }): Promise<Answer>;
    sendInput(p: { id: string; input: string }): Promise<unknown>;
  };
  appSettings: { get(): Promise<Settings>; save(s: Settings): Promise<Answer> };
  mcp: { list(p: { provider: string }): Promise<{ servers: Server[] }>; update(p: Server & { provider: string; renamedFrom?: string }): Promise<Answer> };
  settings: { save(s: Record<string, unknown>): Promise<Answer> };
} };

const HOOKS = path.resolve('hooks');
const DIST = path.resolve('electron', 'dist');

/** Named `claude`: Tars's own hooks run as Claude Code runs them, and `--resume` continues the session it names. */
const STAND_IN = String.raw`
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const { spawnSync } = require('child_process');
const args = process.argv.slice(2);
const resumed = args.indexOf('--resume');
const sid = resumed === -1 ? crypto.randomUUID() : args[resumed + 1];
const dir = path.join(process.env.HOME, '.claude', 'projects', process.cwd().replace(/[^a-zA-Z0-9]/g, '-'));
fs.mkdirSync(dir, { recursive: true });
const transcript = path.join(dir, sid + '.jsonl');
if (!fs.existsSync(transcript)) fs.writeFileSync(transcript, '');
fs.appendFileSync(path.join(process.env.HOME, 'launches.jsonl'), JSON.stringify({ id: process.env.CLAUDE_AGENT_ID, version: VERSION, sid, resumed: resumed !== -1 }) + '\n');
const [command, first] = process.platform === 'win32'
  ? [process.execPath, [path.join(HOOKS, 'tars-hook.mjs'), 'session-start']] : ['/bin/bash', [path.join(HOOKS, 'session-start.sh')]];
spawnSync(command, first, {
  input: JSON.stringify({ session_id: sid, cwd: process.cwd(), transcript_path: transcript, hook_event_name: 'SessionStart', source: resumed === -1 ? 'startup' : 'resume' }),
  env: process.env, timeout: 20000,
});
process.stdout.write('ready ' + sid + '\r\n> ');
process.stdin.setRawMode(true);
process.stdin.resume();
`;

const TOOLS = { command: 'node', args: ['/opt/docs/server.js'], env: { DOCS_KEY: 'e2e-docs-value' } };

function seed() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-new-program-'));
  const project = path.join(fs.realpathSync(home), 'projects', 'demo');
  const dir = path.join(home, '.tars');
  const bin = path.join(home, 'bin');
  for (const d of [project, dir, bin, path.join(home, '.claude')]) fs.mkdirSync(d, { recursive: true });
  const install = (version: string) => writeNodeCli(path.join(bin, process.platform === 'win32' ? 'claude.cjs' : 'claude'),
    `const HOOKS = ${JSON.stringify(HOOKS)}, VERSION = ${JSON.stringify(version)};\n${STAND_IN}`);
  const cli = install('1');
  const agent = (id: string, name: string, role = 'worker') => ({
    id, name, character: 'robot', provider: 'claude', status: 'idle', role, permissionMode: 'normal',
    projectPath: project, skills: [], cliPath: cli, createdAt: '2026-12-01T08:00:00.000Z', lastActivity: '2026-12-01T08:00:00.000Z',
  });
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([agent('lead', 'Project Lead', 'orchestrator'), agent('worker', 'Build Worker')], null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({
    autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', cliPaths: { claude: cli, additionalPaths: [bin] },
  }));
  fs.writeFileSync(path.join(home, '.claude', 'mcp.json'), JSON.stringify({ mcpServers: { docs: TOOLS } }, null, 2));
  const readJson = (...file: string[]) => JSON.parse(fs.readFileSync(path.join(home, ...file), 'utf8'));
  return {
    home, bin, cli, install,
    settings: () => readJson('.tars', 'app-settings.json') as Settings,
    servers: () => readJson('.claude', 'mcp.json').mcpServers as Record<string, unknown>,
    claudeSettings: () => readJson('.claude', 'settings.json') as Record<string, unknown>,
    launches: (id: string) => {
      const file = path.join(home, 'launches.jsonl');
      const all = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
      return all.filter((l: { id: string }) => l.id === id) as Array<{ id: string; version: string; sid: string; resumed: boolean }>;
    },
  };
}

async function open(home: string, port: string, answers: string[] = []): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: port, DOROTHY_E2E: '1' },
  });
  await answerNewPrograms(app, answers);
  const page = await app.firstWindow();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!(window as unknown as Partial<Api>).electronAPI);
  return { app, page };
}

const list = (page: Page) => page.evaluate(() => (window as unknown as Api).electronAPI.agent.list());
const saveAgain = (page: Page) => page.evaluate(async () => {
  const { appSettings } = (window as unknown as Api).electronAPI;
  return appSettings.save(await appSettings.get());
});
/** A server saved as the Tool servers form saves it: what the list gave, its values masked. */
const saveServer = (page: Page, name: string, as = name) => page.evaluate(async ([name, as]) => {
  const { mcp } = (window as unknown as Api).electronAPI;
  const server = (await mcp.list({ provider: 'claude' })).servers.find(s => s.name === name)!;
  return mcp.update({ provider: 'claude', ...server, name: as, ...(as === name ? {} : { renamedFrom: name }) });
}, [name, as] as const);
const start = async (page: Page, id: string) => {
  await page.evaluate(i => (window as unknown as Api).electronAPI.agent.start({ id: i, prompt: '' }), id);
  await expect.poll(async () => { const a = (await list(page)).find(x => x.id === id); return !!a?.cliRunning && !!a.currentSessionId; }, { timeout: 90_000, message: `${id} started` }).toBe(true);
};

test('normal work never asks about a program: known ones, an update, a restart, an agent started again or woken', async () => {
  test.setTimeout(420_000);
  const s = seed();
  const port = apiPort(32076);
  const values: Record<string, unknown> = {};
  const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };
  let { app, page } = await open(s.home, port);
  try {
    // ── Started, and saved again as they are ──
    for (const id of ['lead', 'worker']) await start(page, id);
    const saved = {
      settings: await saveAgain(page),
      server: await saveServer(page, 'docs'),
      renamed: await saveServer(page, 'docs', 'team-docs'),
      agent: await page.evaluate(cli => (window as unknown as Api).electronAPI.agent.update({ id: 'worker', name: 'Night Worker', cliPath: cli }), s.cli),
    };
    keep({ saved: Object.fromEntries(Object.entries(saved).map(([k, v]) => [k, { success: v.success, error: v.error }])), servers: Object.keys(s.servers()) });
    for (const [what, answer] of Object.entries(saved)) expect(answer.success, `${what}: ${answer.error}`).toBe(true);
    expect(s.servers()['team-docs'], 'renamed with its key').toEqual(TOOLS);
    expect((await list(page)).find(a => a.id === 'worker')!.name).toBe('Night Worker');

    // ── The program updated, its agent stopped and started ──
    s.install('2');
    await page.evaluate(() => (window as unknown as Api).electronAPI.agent.stop('worker'));
    await expect.poll(async () => (await list(page)).find(a => a.id === 'worker')!.cliRunning ?? false, { timeout: 30_000 }).toBe(false);
    await start(page, 'worker');
    expect(s.launches('worker').at(-1)!.version, 'the updated program runs').toBe('2');
    expect((await saveAgain(page)).success).toBe(true);

    // ── Asleep, then woken by a key ──
    const beforeSleep = s.launches('worker').length;
    await expect.poll(async () => {
      const checked = await app.evaluate(async (_e, { dist, windows }) => {
        const req = process.mainModule!.require;
        const { agents } = req(`${dist}/core/agent-manager.js`);
        const { ptyProcesses } = req(`${dist}/core/pty-manager.js`);
        const fortyMinutesAgo = new Date(Date.now() - 40 * 60_000).toISOString();
        for (const a of agents.values()) { a.statusSince = a.restSince = fortyMinutesAgo; a.lastTurnStartedAt = undefined; a.workHandedAt = undefined; }
        // Windows has no process table for the pass to read: it is handed the stand-ins', as in agent-asleep-ui.spec.ts.
        const read = windows ? {
          procs: async () => [...agents.values()].filter((a) => a.ptyId && ptyProcesses.has(a.ptyId))
            .map((a) => ({ pid: ptyProcesses.get(a.ptyId).pid, ppid: process.pid, stat: 'S', age: 2400, command: 'node claude' })),
        } : undefined;
        return req(`${dist}/services/agent-sleep.js`).checkSleep(undefined, read) as Promise<Array<{ agentId: string; slept: boolean }>>;
      }, { dist: DIST, windows: process.platform === 'win32' });
      return checked.find(o => o.agentId === 'worker')?.slept ?? (await list(page)).find(a => a.id === 'worker')!.status;
    }, { timeout: 60_000, intervals: [500] }).toBe(true);
    await expect.poll(async () => (await list(page)).find(a => a.id === 'worker')!.status).toBe('asleep');
    await page.evaluate(() => (window as unknown as Api).electronAPI.agent.sendInput({ id: 'worker', input: 'x' }));
    await expect.poll(() => s.launches('worker').length, { timeout: 60_000, message: 'woken' }).toBe(beforeSleep + 1);
    expect(s.launches('worker').at(-1)!.resumed, 'on its conversation').toBe(true);
    await stepShot(page, '01-normal-work');
    keep({ askedBeforeRestart: await newProgramsAsked(app) });
    expect(values.askedBeforeRestart).toEqual([]);

    // ── Tars quit and opened again ──
    await app.close();
    ({ app, page } = await open(s.home, port));
    await start(page, 'worker');
    expect((await saveAgain(page)).success).toBe(true);
    expect((await saveServer(page, 'team-docs')).success).toBe(true);
    await stepShot(page, '02-after-a-restart');
    keep({ launches: s.launches('worker'), askedAfterRestart: await newProgramsAsked(app) });
    expect(values.askedAfterRestart).toEqual([]);
  } finally {
    await app.close().catch(() => undefined);
    await removeHome(s.home);
  }
});

test('a new program is saved after an Allow, once and for all, and nothing of its save after a Cancel', async () => {
  test.setTimeout(240_000);
  const s = seed();
  const port = apiPort(32076);
  const [allowed, cancelled, third] = ['codex-new', 'gh-new', 'node-new'].map(name => path.join(s.bin, name));
  const values: Record<string, unknown> = {};
  const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };
  const savePath = (page: Page, key: string, value: string, more: Settings = {}) => page.evaluate(async ([key, value, more]) => {
    const { appSettings } = (window as unknown as Api).electronAPI;
    return appSettings.save({ ...more, cliPaths: { ...(await appSettings.get()).cliPaths, [key]: value } });
  }, [key, value, more] as const);
  let { app, page } = await open(s.home, port, ['Allow', 'Cancel', 'Allow']);
  try {
    // ── Allow ──
    const first = await savePath(page, 'codex', allowed);
    keep({ first, afterFirst: s.settings().cliPaths });
    expect(first.success, first.error).toBe(true);
    expect(s.settings().cliPaths!.codex).toBe(allowed);
    const [question] = await newProgramsAsked(app);
    keep({ question });
    expect(question).toMatchObject({ buttons: ['Cancel', 'Allow'], onWindow: true });
    expect(question.detail).toContain(`Program: ${allowed}`);

    // ── Cancel: nothing of that save, and no second question at once ──
    const second = await savePath(page, 'gh', cancelled, { notificationsEnabled: false, keepAwake: 'never' });
    const atOnce = await savePath(page, 'node', third);
    keep({ second, atOnce, afterSecond: s.settings() });
    expect(second).toEqual({ success: false, error: 'Not saved. You did not allow this program.' });
    expect(atOnce.success).toBe(false);
    expect(atOnce.error).toMatch(/^Not saved\./);
    expect(s.settings().cliPaths!.gh ?? '').toBe('');
    expect(s.settings().cliPaths!.node ?? '').toBe('');
    expect(s.settings().keepAwake).not.toBe('never');
    expect(await newProgramsAsked(app)).toHaveLength(2);

    // ── Claude Code's settings: one key ──
    const env = await page.evaluate(() => (window as unknown as Api).electronAPI.settings.save({ env: { A: '1' } }));
    const own = await page.evaluate(() => (window as unknown as Api).electronAPI.settings.save({ includeCoAuthoredBy: false }));
    keep({ env, own });
    expect(env.success).toBe(false);
    expect(own.success, own.error).toBe(true);
    expect(s.claudeSettings().includeCoAuthoredBy).toBe(false);
    expect(s.claudeSettings().env).toBeUndefined();
    await stepShot(page, '03-after-the-questions');

    // ── Allowed once: cleared, Tars opened again, set again ──
    expect((await savePath(page, 'codex', '')).success).toBe(true);
    await app.close();
    ({ app, page } = await open(s.home, port));
    const again = await savePath(page, 'codex', allowed);
    keep({ again, askedAgain: await newProgramsAsked(app) });
    expect(again.success, again.error).toBe(true);
    expect(values.askedAgain).toEqual([]);
  } finally {
    await app.close().catch(() => undefined);
    await removeHome(s.home);
  }
});
