import { test, expect, _electron as electron, type Page } from '@playwright/test';
import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, recordValues, removeHome, seedSandbox, stepShot, writeNodeCli } from './fixture.mjs';
import { DEV_URL, PORT_OFFSET, apiPort } from './ports.mjs';

/**
 * A worker whose claude is started by a script of the user's asks its orchestrator, as one installed by claude's own
 * installer does (BAC-919, line 7 of the matrix). Tars asks the script its version before the launch, and hands the
 * state mod to the claude behind it; without the mod the question stays in the worker's terminal, where nobody looks.
 *
 * How it fails, written before the change:
 * 1. the worker's first session goes without the mod, and its question never reaches Tars nor its orchestrator;
 * 2. a script that never answers `--version` keeps its agent from starting, is left running, or gets the mod;
 * 3. a script is run more than once for its version;
 * 4. (the real claude) the mod does not load behind a script, or the answer does not come back to the model;
 * 5. a start from the window, while the script of a worker its orchestrator has just started is being asked, opens a
 *    second terminal, ends the first one, or types a launch line into the claude that comes up;
 * 6. a script slower than the 3 s a launch waits never gets its worker the mod, whose next start asks it all over again.
 * Red before the change: 1 and 4; 5 while the start was not one at a time; 6 while the question ended
 * with the launch.
 *
 * First, stand-ins in a sandbox: they ask Tars only when they were handed the mod, as claude does. Then, opt-in
 * (E2E_LIVE=1, a native claude in E2E_CLAUDE or on the PATH), the real Claude Code against a model on the loopback
 * (e2e/live/fake-messages-api.mjs), its worker started over the API by its orchestrator.
 * The artefact: values.json (what each agent was started with, the runs for a version, the answers, the register), and
 * a screenshot.
 * Skipped on Windows, which starts no such script: there a .cmd is read through to its program (state-mod.test.ts, 19).
 */

type Api = { electronAPI: { agent: {
  start(o: { id: string; prompt: string }): Promise<unknown>;
  stop(id: string): Promise<unknown>;
  permissionDecisions(o: { agentId: string; limit: number }): Promise<Array<{ decision: string; by: { kind: string }; delivered?: string }>>;
} } };
const lines = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean) : []);
const rows = (file: string) => lines(file).map(l => JSON.parse(l));
const register = async (page: Page, agentId: string) => (await page.evaluate(id => (window as unknown as Api).electronAPI.agent.permissionDecisions({ agentId: id, limit: 5 }), agentId))
  .map(e => ({ decision: e.decision, by: e.by.kind, delivered: e.delivered }));

/** The orchestrator: it starts the workers named, then allows whatever its workers ask, each with its own token. */
function leadStandIn(home: string, starts: Array<{ id: string; prompt: string }> = []): string {
  return writeNodeCli(path.join(home, 'lead.cjs'), [
    "const fs = require('fs'); const crypto = require('crypto');",
    "if (process.argv.includes('--version')) { console.log('2.1.289 (Claude Code)'); process.exit(0); }",
    `const seen = ${JSON.stringify(path.join(home, 'lead-seen.jsonl'))};`,
    "const note = row => fs.appendFileSync(seen, JSON.stringify(row) + '\\n');",
    "const auth = { Authorization: 'Bearer ' + process.env.CLAUDE_MGR_API_TOKEN, 'Content-Type': 'application/json' };",
    "const api = (route, body) => fetch(process.env.CLAUDE_MGR_API_URL + route, { headers: auth, ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) }).then(async r => ({ ...(await r.json()), status: r.status }));",
    "(async () => {",
    "  await api('/api/hooks/status', { agent_id: process.env.CLAUDE_AGENT_ID, session_id: crypto.randomUUID(), status: 'idle', source: 'startup' });",
    `  for (const { id, prompt } of ${JSON.stringify(starts)}) note({ started: id, status: (await api('/api/agents/' + id + '/start', { prompt })).status });`,
    "  for (;;) {",
    "    const { questions = [] } = await api('/api/worker-questions').catch(() => ({}));",
    "    for (const q of questions) {",
    "      const r = await api('/api/worker-questions/' + q.workerId + '/answer', { decision: 'allow', fingerprint: q.fingerprint });",
    "      note({ worker: q.workerId, command: q.fields && q.fields.command, success: r.success });",
    "    }",
    "    await new Promise(r => setTimeout(r, 500));",
    "  }",
    "})();",
    "process.stdin.resume();",
    '',
  ].join('\n'));
}

/** A claude that asks Tars before a call when it was handed the mod, and its own terminal otherwise. */
function workerStandIn(home: string): string {
  return writeNodeCli(path.join(home, 'worker.cjs'), [
    "const fs = require('fs'); const crypto = require('crypto');",
    "if (process.argv.includes('--version')) { console.log('2.1.312 (Claude Code)'); process.exit(0); }",
    "const agent = process.env.CLAUDE_AGENT_ID;",
    "const mod = process.env.CLAUDE_CODE_ENABLE_FUNCTION_HOOKS === '1' && fs.existsSync(String(process.env.CLAUDE_CODE_PLUGIN_DIRS) + '/hooks');",
    `fs.appendFileSync(${JSON.stringify(path.join(home, 'started.jsonl'))}, JSON.stringify({ agent, mod, task: process.argv.some(a => a.includes('Check the harbor lights')) }) + '\\n');`,
    "const session_id = crypto.randomUUID();",
    "const post = (route, body) => fetch(process.env.CLAUDE_MGR_API_URL + route, {",
    "  method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.CLAUDE_MGR_API_TOKEN },",
    "  body: JSON.stringify({ agent_id: agent, session_id, ...body }),",
    "}).then(r => r.json());",
    "(async () => {",
    "  await post('/api/hooks/status', { status: 'idle', source: 'startup', ...(mod ? { via: 'mod' } : {}) });",
    "  await post('/api/hooks/status', { status: 'running', event: 'UserPromptSubmit', current_task: 'Run the checks', ...(mod ? { via: 'mod' } : {}) });",
    "  if (!mod) { process.stdout.write('Do you want to proceed? asked in this terminal\\r\\n'); return; }",
    "  let answer;",
    "  do answer = await post('/api/hooks/permission', { tool: 'Bash', input: { command: 'npm test' }, tool_use_id: 'toolu_' + agent });",
    "  while (answer.decision === 'pending');",
    `  fs.appendFileSync(${JSON.stringify(path.join(home, 'answers.jsonl'))}, JSON.stringify({ agent, decision: answer.decision }) + '\\n');`,
    "  process.stdout.write('npm test: ' + answer.decision + '\\r\\n');",
    "})();",
    "process.stdin.resume();",
    '',
  ].join('\n'));
}

/** A script that starts `claude`, noting each time it is asked a version; `onVersion` first, when it is. */
function script(file: string, claude: string, onVersion = ''): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo $$ >> "$0.asked"; ${onVersion || ':'}; fi\nexec '${claude}' "$@"\n`, { mode: 0o755 });
  return file;
}

test('a worker started by a script asks its orchestrator, and one whose script never answers starts without the mod', async () => {
  test.skip(process.platform === 'win32', 'Windows starts no shell script as a CLI');
  test.setTimeout(240_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-claude-script-'));
  seedSandbox(home);
  const project = path.join(home, 'projects', 'tars');
  const worker = workerStandIn(home);
  const scripted = script(path.join(home, 'scripts', 'claude'), worker);
  const stuck = script(path.join(home, 'stuck', 'claude'), worker, 'exec sleep 600');
  // Past the three seconds a launch waits, under the eight a script has to answer.
  const late = script(path.join(home, 'late', 'claude'), worker, 'sleep 5');
  const agent = (id: string, name: string, cliPath: string, more = {}) => ({
    id, name, character: 'robot', provider: 'claude', status: 'idle', role: 'worker', projectPath: project, skills: [], cliPath,
    createdAt: '2026-12-24T08:00:00.000Z', lastActivity: '2026-12-24T08:00:00.000Z', ...more,
  });
  fs.writeFileSync(path.join(home, '.tars', 'agents.json'), JSON.stringify([
    agent('lead', 'Lead', leadStandIn(home), { role: 'orchestrator', permissionMode: 'bypass' }),
    agent('scripted', 'Frontend Engineer', scripted),
    agent('stuck', 'Test Engineer', stuck),
    agent('late', 'Harbor Engineer', late),
  ], null, 2));

  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31750), DOROTHY_E2E: '1' },
  });
  try {
    const page = await app.firstWindow();
    await page.goto(`${DEV_URL}/`, { waitUntil: 'domcontentloaded' });
    const started = () => rows(path.join(home, 'started.jsonl')) as Array<{ agent: string; mod: boolean }>;
    await expect.poll(() => started().map(s => s.agent).sort(), { timeout: 120_000 }).toEqual(['late', 'scripted', 'stuck']);
    recordValues({ started: started(), asked: { scripted: lines(`${scripted}.asked`).length, stuck: lines(`${stuck}.asked`).length } });
    expect(started().find(s => s.agent === 'scripted')?.mod, 'the claude behind the script was handed the mod').toBe(true);
    expect(started().find(s => s.agent === 'stuck')?.mod, 'nobody knows what the silent script starts').toBe(false);
    expect(started().find(s => s.agent === 'late')?.mod, 'the slow script had not answered yet').toBe(false);

    await expect.poll(() => rows(path.join(home, 'answers.jsonl')), { timeout: 60_000 }).toEqual([{ agent: 'scripted', decision: 'allow' }]);
    await expect.poll(() => register(page, 'scripted'), { timeout: 15_000 }).toEqual([{ decision: 'allow', by: 'chef', delivered: 'hook' }]);
    const leadSeen = rows(path.join(home, 'lead-seen.jsonl'));
    recordValues({ leadSeen, register: await register(page, 'scripted') });
    await stepShot(page, 'answered-by-the-lead');
    expect(leadSeen).toEqual([{ worker: 'scripted', command: 'npm test', success: true }]);

    const pids = lines(`${stuck}.asked`).map(Number);
    const alive = () => pids.filter(pid => { try { process.kill(pid, 0); return true; } catch { return false; } });
    await expect.poll(alive, { timeout: 15_000 }).toEqual([]);
    expect({ scripted: lines(`${scripted}.asked`).length, stuck: pids.length }).toEqual({ scripted: 1, stuck: 1 });

    // The slow script answered behind its worker's first start: the next one has the mod, and asks nothing again.
    await page.evaluate(id => (window as unknown as Api).electronAPI.agent.stop(id), 'late');
    await page.evaluate(id => (window as unknown as Api).electronAPI.agent.start({ id, prompt: '' }), 'late');
    const ofLate = () => started().filter(s => s.agent === 'late').map(s => s.mod);
    await expect.poll(ofLate, { timeout: 60_000 }).toEqual([false, true]);
    recordValues({ late: ofLate(), lateAsked: lines(`${late}.asked`).length });
    expect(lines(`${late}.asked`)).toHaveLength(1);
  } finally {
    await app.close();
    await removeHome(home);
  }
});

test('a worker its orchestrator starts, started from the window too while its script is asked, runs once, on its task', async () => {
  test.skip(process.platform === 'win32', 'Windows starts no shell script as a CLI');
  test.setTimeout(240_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-claude-script-'));
  seedSandbox(home);
  const project = path.join(home, 'projects', 'tars');
  // Two seconds to say its version, under the three Tars waits: the window's start lands in them.
  const slow = script(path.join(home, 'slow', 'claude'), workerStandIn(home), 'sleep 2');
  const agent = (id: string, name: string, cliPath: string, more = {}) => ({
    id, name, character: 'robot', provider: 'claude', status: 'idle', role: 'worker', projectPath: project, skills: [], cliPath,
    createdAt: '2026-12-24T08:00:00.000Z', lastActivity: '2026-12-24T08:00:00.000Z', ...more,
  });
  fs.writeFileSync(path.join(home, '.tars', 'agents.json'), JSON.stringify([
    agent('lead', 'Lead', leadStandIn(home, [{ id: 'slow', prompt: 'Check the harbor lights' }]), { role: 'orchestrator', permissionMode: 'bypass' }),
    agent('slow', 'Harbor Engineer', slow),
  ], null, 2));
  const settings = path.join(home, '.tars', 'app-settings.json');
  const seeded = fs.existsSync(settings) ? JSON.parse(fs.readFileSync(settings, 'utf8')) : {};
  fs.writeFileSync(settings, JSON.stringify({ ...seeded, autoStartAgentsOnLaunch: false }));

  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31750), DOROTHY_E2E: '1' },
  });
  try {
    const page = await app.firstWindow();
    await page.goto(`${DEV_URL}/`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window as unknown as Api).electronAPI, null, { timeout: 120_000 });
    const startFromWindow = (id: string) => page.evaluate(id => (window as unknown as Api).electronAPI.agent.start({ id, prompt: '' }), id);
    await startFromWindow('lead');
    await expect.poll(() => lines(`${slow}.asked`).length, { timeout: 60_000, intervals: [100] }).toBe(1);
    const fromTheWindow = await startFromWindow('slow') as { success: boolean; cliRunning?: boolean };

    const started = () => rows(path.join(home, 'started.jsonl')) as Array<{ agent: string; mod: boolean; task: boolean }>;
    await expect.poll(() => rows(path.join(home, 'answers.jsonl')), { timeout: 60_000 }).toEqual([{ agent: 'slow', decision: 'allow' }]);
    const leadSeen = rows(path.join(home, 'lead-seen.jsonl'));
    recordValues({ fromTheWindow, started: started(), asked: lines(`${slow}.asked`).length, leadSeen });
    await stepShot(page, 'started-once');
    expect(fromTheWindow).toMatchObject({ success: false, cliRunning: true });
    expect(started()).toEqual([{ agent: 'slow', mod: true, task: true }]);
    expect(lines(`${slow}.asked`)).toHaveLength(1);
    expect(leadSeen).toContainEqual({ started: 'slow', status: 200 });
  } finally {
    await app.close();
    await removeHome(home);
  }
});

function nativeClaude(): string {
  const found = process.env.E2E_CLAUDE || (() => { try { return execFileSync('which', ['claude']).toString().trim(); } catch { return ''; } })();
  return found ? fs.realpathSync(found) : '';
}

test('the real claude behind a script, started by its orchestrator: the question is answered by it, and the command runs', async () => {
  test.skip(process.env.E2E_LIVE !== '1' || process.platform === 'win32', 'live: E2E_LIVE=1 and a native claude, on macOS or Linux');
  const claude = nativeClaude();
  test.skip(!claude, 'no claude: set E2E_CLAUDE or put claude on PATH');
  test.setTimeout(6 * 60_000);
  const home = fs.mkdtempSync('/tmp/tars-claude-script-');
  const project = path.join(home, 'projects', 'harbor');
  for (const dir of ['.claude', '.tars', 'bin']) fs.mkdirSync(path.join(home, dir), { recursive: true });
  execFileSync('git', ['init', '-q', project]);
  const key = `sk-ant-api03-e2e-live-${'0'.repeat(80)}-AAAAAAAA`;
  const version = execFileSync(claude, ['--version'], { encoding: 'utf8', env: { ...process.env, HOME: home } }).trim().split(' ')[0];
  const trusted = { hasTrustDialogAccepted: true, allowedTools: [], hasCompletedProjectOnboarding: true };
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ theme: 'dark' }));
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({
    numStartups: 5, installMethod: 'native', autoUpdates: false, theme: 'dark', hasCompletedOnboarding: true,
    lastOnboardingVersion: version, lastReleaseNotesSeen: version, customApiKeyResponses: { approved: [key.slice(-20)], rejected: [] },
    projects: { [project]: trusted, [fs.realpathSync(project)]: trusted },
  }));
  const scripted = script(path.join(home, 'bin', 'claude'), claude);
  const agent = (id: string, name: string, cliPath: string, more = {}) => ({
    id, name, character: 'robot', provider: 'claude', status: 'idle', role: 'worker', projectPath: project, skills: [], output: [],
    permissionMode: 'normal', cliPath, lastActivity: new Date().toISOString(), ...more,
  });
  const write = (name: string, value: unknown) => fs.writeFileSync(path.join(home, '.tars', name), JSON.stringify(value, null, 2));
  write('agents.json', [
    agent('scripted', 'Harbor Writer', scripted),
    agent('lead', 'Harbor Lead', leadStandIn(home, [{ id: 'scripted', prompt: 'RUNBASH zeta' }]), { role: 'orchestrator', permissionMode: 'bypass' }),
  ]);
  write('projects.json', [project]);
  write('hermes-connection.json', { mode: 'local', localPort: 9, authMode: 'token' });
  write('app-settings.json', { autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9' });

  const model = 31757 + PORT_OFFSET;
  const modelLog = test.info().outputPath('model.log');
  fs.mkdirSync(path.dirname(modelLog), { recursive: true });
  const stub = spawn(process.execPath, [path.resolve('e2e/live/fake-messages-api.mjs')], {
    env: { PATH: process.env.PATH, FAKE_PORT: String(model), FAKE_LOG: modelLog } as unknown as NodeJS.ProcessEnv, stdio: 'ignore',
  });
  let app: Awaited<ReturnType<typeof launchSandboxed>> | undefined;
  try {
    await expect.poll(() => fetch(`http://127.0.0.1:${model}/`).then(() => true, () => false), { timeout: 15_000 }).toBe(true);
    app = await launchSandboxed(electron, home, {
      env: {
        NODE_ENV: 'development', DOROTHY_DEV_URL: `${DEV_URL}/`, DOROTHY_API_PORT: apiPort(31754), DOROTHY_E2E: '1',
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${model}`, ANTHROPIC_API_KEY: key,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1',
      },
    });
    const page = await app.firstWindow();
    await page.waitForFunction(() => !!(window as unknown as Api).electronAPI, null, { timeout: 120_000 });
    await expect.poll(() => { try { return !!JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8')).hooks; } catch { return false; } }, { timeout: 60_000 }).toBe(true);
    await page.evaluate(() => (window as unknown as Api).electronAPI.agent.start({ id: 'lead', prompt: 'watch your workers' }));

    const ran = () => fs.existsSync(path.join(project, 'ran-zeta.txt'));
    await expect.poll(ran, { timeout: 150_000, message: 'the orchestrator answered, and the command ran' }).toBe(true).catch(() => {});
    const beat = await app.evaluate((_e, dist) => !!process.mainModule!.require(`${dist}/services/state-mod.js`).modBeatFor('scripted'), path.resolve('electron/dist'));
    const log = path.join(home, '.tars', 'logs', 'hooks.log');
    const dialogs = lines(log).filter(l => l.includes('PERMISSION_REQUEST') && l.includes('AGENT_ID=scripted ')).length;
    const permissions = lines(path.join(home, '.tars', 'logs', 'permissions.log'));
    const values = { claude: version, ran: ran(), beat, dialogs, asked: lines(`${scripted}.asked`).length, leadSeen: rows(path.join(home, 'lead-seen.jsonl')), register: await register(page, 'scripted') };
    recordValues({ ...values, permissions });
    await stepShot(page, 'real-claude-answered-by-the-lead');
    expect(values).toEqual({
      claude: version, ran: true, beat: true, dialogs: 0, asked: 1,
      leadSeen: [{ started: 'scripted', status: 200 }, { worker: 'scripted', command: 'echo zeta > ran-zeta.txt', success: true }],
      register: [{ decision: 'allow', by: 'chef', delivered: 'hook' }],
    });
    // And the model reads the command's result: the turn went on by itself.
    await expect.poll(() => rows(modelLog).some(e => typeof e.toolResult === 'string'), { timeout: 60_000 }).toBe(true);
  } finally {
    await app?.close().catch(() => {});
    stub.kill();
    await removeHome(home);
  }
});
