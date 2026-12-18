import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { launchSandboxed, recordValues, removeHome } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * An agent's own worktree, set safely (BAC-927, B3 and B5 of 18/12). On 2.1.0 (17e73c6ebc) the owner set a worker's
 * worktree in Agents > Edit to the name of the clone he had made for it, typed a little wrong, and Tars made a new git
 * worktree with a new branch in the project's own .git, without a word. update_agent could not set a worktree at all,
 * the window could not take one away or change it, and a save ended the terminal while its CLI worked.
 *
 * The ways it can go wrong, written before the code, each a step below:
 * 1. A name that matches no folder makes a new git worktree, silently (the incident): from the window as from
 *    update_agent, nothing is made unless the call says create, and the refusal says so (worktree_missing).
 * 2. A folder that exists is covered: a clone the owner made is taken as it is, its files, its HEAD, its own .git and
 *    the absence of a node_modules untouched, and the project gets no new worktree. The answer says it was taken.
 * 3. A folder that is not a git checkout's top (an old `.worktrees/feat` holding others) is taken without a word:
 *    refused (worktree_not_checkout).
 * 4. A value that leaves the project's `.worktrees` (`../..`, an absolute path elsewhere, a link inside pointing out):
 *    refused (worktree_outside), and nothing is written.
 * 5. An orchestrator sets the worktree of another project's agent: refused (other_project).
 * 6. A worktree changed while a CLI works in the agent's terminal cuts it: refused (cli_running), the CLI untouched.
 * 7. A new worktree asked for explicitly (create) is made, on that branch, and the answer says it was made.
 * 8. The agent goes on in its old folder, or on its old conversation: its next start runs in the new folder, on a new
 *    session (no --resume).
 * 9. A worktree, once set, cannot be taken away: enabled false detaches it, and deletes nothing.
 * 10. The window takes another path than update_agent: the window's agent:update and its preview (agent:worktree-check)
 *    give the same answers.
 * 11. The window cannot tell a clone from an old plain folder before a save: agent:worktree-folders lists each folder
 *    of .worktrees with its kind (worktree, clone, folder, link) and branch, and the agents in it.
 * 12. (the Audit's M2 on #952) The window's refusal of a name with no folder asks for what the window cannot do
 *    (create): it must say what the user can do there.
 * 13. (the Audit's Low 2 on #952) Deleting the agent deletes the folder it took as it was (git worktree remove), as if
 *    Tars had made it: it must be kept, and said kept.
 * The artefact: values.json (every answer, the records, every launch with its folder), launches.jsonl.
 * Red on 17e73c6ebc: step 1 makes `.worktrees/feat/backend-8` from the window, and update_agent refuses `worktree`.
 */

const HOOKS = path.resolve('hooks');

/** Claude Code's stand-in, as update-agent.spec.ts has it, recording the folder each launch runs in. */
const CLAUDE_STAND_IN = String.raw`
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const { spawnSync } = require('child_process');
if (!process.stdin.isTTY) process.exit(0);
const id = process.env.CLAUDE_AGENT_ID;
const args = process.argv.slice(2);
const resumed = args.indexOf('--resume');
const forked = args.includes('--fork-session');
const sid = resumed === -1 || forked ? crypto.randomUUID() : args[resumed + 1];
const dir = path.join(process.env.HOME, '.claude', 'projects', process.cwd().replace(/[^a-zA-Z0-9]/g, '-'));
fs.mkdirSync(dir, { recursive: true });
const transcript = path.join(dir, sid + '.jsonl');
if (!fs.existsSync(transcript)) fs.writeFileSync(transcript, '');
const flag = (name) => { const i = args.indexOf(name); return i === -1 ? null : args[i + 1]; };
fs.appendFileSync(LAUNCHES, JSON.stringify({ bin: 'claude', agent: id || null, pid: process.pid, sid, cwd: process.cwd(), resume: flag('--resume'), argv: args }) + '\n');
const hook = (name, payload) => spawnSync('/bin/bash', [path.join(HOOKS, name)], {
  input: JSON.stringify({ session_id: sid, cwd: process.cwd(), transcript_path: transcript, ...payload }), env: { ...process.env, CLAUDE_PID: String(process.pid) }, timeout: 20000,
});
const line = (o) => fs.appendFileSync(transcript, JSON.stringify(o) + '\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function turn(prompt) {
  hook('user-prompt-submit.sh', { hook_event_name: 'UserPromptSubmit', prompt });
  line({ type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: prompt } });
  line({ type: 'assistant', timestamp: new Date().toISOString(), message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } });
  await sleep(200);
  hook('on-stop.sh', { hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: 'done' });
}
process.stdin.setRawMode(true);
hook('session-start.sh', { hook_event_name: 'SessionStart', source: resumed === -1 ? 'startup' : 'resume' });
process.stdout.write('CLAUDE-OF-' + id + ' session ' + sid + '\r\n> ');
const dashes = args.indexOf('--');
const launchPrompt = dashes === -1 ? '' : args.slice(dashes + 1).join(' ');
let buffer = '';
let pasting = false;
let queue = Promise.resolve();
if (launchPrompt.trim()) queue = queue.then(() => turn(launchPrompt));
process.stdin.on('data', (data) => {
  for (const piece of data.toString().split(/(\x1b\[20[01]~)/)) {
    if (piece === '\x1b[200~') { pasting = true; continue; }
    if (piece === '\x1b[201~') { pasting = false; continue; }
    for (const ch of piece) {
      if (ch === '\r' && !pasting) {
        const typed = buffer;
        buffer = '';
        if (typed.trim()) queue = queue.then(() => turn(typed));
      } else if (ch === '\x7f') buffer = buffer.slice(0, -1);
      else buffer += ch;
    }
  }
});
process.stdin.resume();
`;

type Launch = { bin: string; agent: string | null; pid: number; sid?: string; cwd?: string; resume?: string | null; argv: string[] };
type Said = { text: string; isError: boolean };
type WindowAnswer = { success: boolean; error?: string; code?: string; worktree?: { outcome?: string; worktreePath?: string; branchName?: string } };

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('an agent\'s worktree is set safely: an existing folder taken as it is, a new one only when asked, never outside, never under a working CLI', async () => {
  test.setTimeout(300_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-agent-worktree-'));
  const project = path.join(home, 'projects', 'demo');
  const elsewhere = path.join(home, 'projects', 'elsewhere');
  const outside = path.join(home, 'outside');
  const dir = path.join(home, '.tars');
  const bin = path.join(home, 'bin');
  for (const d of [project, elsewhere, outside, dir, bin]) fs.mkdirSync(d, { recursive: true });
  const git = (cwd: string, args: string[]) => execFileSync('git', ['-c', 'user.name=E2E', '-c', 'user.email=e2e@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
    cwd, encoding: 'utf8', env: { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: '1', LC_ALL: 'C' },
  }).trim();
  // The project, a git repository with one commit; the clone its owner made for the worker, with a file of its own;
  // an old folder that is no checkout, holding another; a git repository outside, and a link to it inside.
  for (const repo of [project, elsewhere, outside]) {
    git(repo, ['init', '-q', '-b', 'main']);
    fs.writeFileSync(path.join(repo, 'README.md'), `# ${path.basename(repo)}\n`);
    git(repo, ['add', 'README.md']);
    git(repo, ['commit', '-q', '-m', 'first']);
  }
  const worktrees = path.join(project, '.worktrees');
  const clone = path.join(worktrees, 'Helper-tars');
  git(project, ['clone', '-q', project, clone]);
  fs.writeFileSync(path.join(clone, 'KEEP.txt'), 'the owner\'s own file\n');
  const cloneHead = git(clone, ['rev-parse', 'HEAD']);
  const oldFolder = path.join(worktrees, 'feat', 'backend');
  fs.mkdirSync(oldFolder, { recursive: true });
  fs.writeFileSync(path.join(oldFolder, 'notes.txt'), 'april\n');
  const link = path.join(worktrees, 'escape');
  fs.symlinkSync(outside, link, 'dir');

  const launchesFile = path.join(home, 'launches.jsonl');
  const claudeCli = path.join(bin, 'claude');
  fs.writeFileSync(claudeCli, `#!${process.execPath}\nconst HOOKS = ${JSON.stringify(HOOKS)};\nconst LAUNCHES = ${JSON.stringify(launchesFile)};\n${CLAUDE_STAND_IN}`, { mode: 0o755 });
  const seeded = (id: string, name: string, role: string, projectPath: string) => ({
    id, name, character: 'robot', provider: 'claude', status: 'idle', role, permissionMode: 'bypass',
    projectPath, skills: [], createdAt: '2026-12-18T08:00:00.000Z', lastActivity: '2026-12-18T08:00:00.000Z',
  });
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([
    seeded('o1', 'Lead', 'orchestrator', project), seeded('w9', 'Helper', 'worker', project), seeded('far', 'Far', 'worker', elsewhere),
  ], null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project, elsewhere]));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, cliPaths: { claude: claudeCli } }));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  const port = apiPort(31453);
  const dist = path.resolve('electron', 'dist');
  const values: Record<string, unknown> = { home, project, clone, cloneHead };
  const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };

  const app: ElectronApplication = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: port, DOROTHY_E2E: '1' },
  });
  const servers: ChildProcessWithoutNullStreams[] = [];
  try {
    const page = await app.firstWindow();
    await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window as unknown as { electronAPI?: unknown }).electronAPI);

    /** The orchestrator MCP server, run as `agentId` with the identity Tars hands it (update-agent.spec.ts). */
    const mcpAs = async (agentId: string) => {
      const identity = await app.evaluate((_e, { dist, agentId }) => {
        const tokens = process.mainModule!.require(`${dist}/core/agent-tokens.js`);
        return { token: tokens.mintRunToken(agentId).token as string, instance: tokens.tarsInstanceId() as string };
      }, { dist, agentId });
      const server = spawn(process.execPath, [path.resolve('mcp-orchestrator', 'dist', 'bundle.js')], {
        env: {
          PATH: process.env.PATH ?? '', HOME: home, CLAUDE_MGR_API_URL: `http://127.0.0.1:${port}`, CLAUDE_MGR_API_TOKEN: identity.token,
          CLAUDE_AGENT_ID: agentId, CLAUDE_PROJECT_PATH: project, TARS_INSTANCE_ID: identity.instance,
        },
      });
      servers.push(server);
      let said = '';
      server.stderr.on('data', (chunk) => { said = (said + chunk).slice(-2000); });
      const replies = new Map<number, (msg: { result?: { content?: Array<{ text?: string }>; isError?: boolean }; error?: unknown }) => void>();
      let buffered = '';
      server.stdout.on('data', (chunk) => {
        buffered += chunk;
        for (let at = buffered.indexOf('\n'); at >= 0; at = buffered.indexOf('\n')) {
          const line = buffered.slice(0, at);
          buffered = buffered.slice(at + 1);
          if (!line.trim()) continue;
          const msg = JSON.parse(line);
          if (typeof msg.id === 'number') replies.get(msg.id)?.(msg);
        }
      });
      let nextId = 1;
      const rpc = (method: string, params: unknown) => new Promise<Parameters<NonNullable<ReturnType<typeof replies.get>>>[0]>((resolve, reject) => {
        const id = nextId++;
        const late = setTimeout(() => reject(new Error(`the orchestrator MCP server of ${agentId} did not answer ${method} in 60 s; it said: ${said}`)), 60_000);
        replies.set(id, (msg) => { clearTimeout(late); resolve(msg); });
        server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
      await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } });
      server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
      return async (name: string, args: Record<string, unknown>): Promise<Said> => {
        const reply = await rpc('tools/call', { name, arguments: args });
        return { text: reply.result?.content?.map((c) => c.text ?? '').join('\n') ?? JSON.stringify(reply.error), isError: !!reply.result?.isError || !!reply.error };
      };
    };
    const lead = await mcpAs('o1');

    const launches = () => (fs.existsSync(launchesFile) ? fs.readFileSync(launchesFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as Launch) : []);
    const records = () => {
      const saved = JSON.parse(fs.readFileSync(path.join(dir, 'agents.json'), 'utf8')) as { agents?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>;
      return Array.isArray(saved) ? saved : saved.agents ?? [];
    };
    const recordOf = (id: string) => records().find((a) => a.id === id);
    const worktreeOf = (id: string) => ({ worktreePath: recordOf(id)?.worktreePath ?? null, branchName: recordOf(id)?.branchName ?? null });
    const projectWorktrees = () => git(project, ['worktree', 'list', '--porcelain']).split('\n').filter((l) => l.startsWith('worktree ')).length;
    const branches = () => git(project, ['branch', '--format=%(refname:short)']).split('\n').filter(Boolean).sort();
    const windowUpdate = (params: Record<string, unknown>) => page.evaluate((params) => {
      const api = (window as unknown as { electronAPI: { agent: { update(p: unknown): Promise<unknown> } } }).electronAPI;
      return api.agent.update(params);
    }, params) as Promise<WindowAnswer>;
    const windowCheck = (agentId: string, value: string) => page.evaluate(({ agentId, value }) => {
      const api = (window as unknown as { electronAPI: { agent: { checkWorktree(id: string, v: string): Promise<unknown> } } }).electronAPI;
      return api.agent.checkWorktree(agentId, value);
    }, { agentId, value }) as Promise<{ outcome?: string; worktreePath?: string; branchName?: string; error?: string; code?: string }>;
    const real = (p: string) => fs.realpathSync(p);

    // ── 1. The incident, in the window: a name that matches no folder makes nothing ──
    const incident = await windowUpdate({ id: 'w9', worktree: { enabled: true, branchName: 'feat/backend-8' } });
    keep({ incident, afterIncident: worktreeOf('w9') });
    expect(incident.success).toBe(false);
    expect(incident.code).toBe('worktree_missing');
    expect(incident.error).toMatch(/create a new agent with its own worktree/);
    expect(incident.error).not.toMatch(/ask again with create/);
    expect(fs.existsSync(path.join(worktrees, 'feat', 'backend-8'))).toBe(false);
    expect(projectWorktrees()).toBe(1);
    expect(branches()).toEqual(['main']);
    expect(worktreeOf('w9')).toEqual({ worktreePath: null, branchName: null });
    // The same through update_agent.
    const missing = await lead('update_agent', { id: 'w9', worktree: { enabled: true, branchName: 'feat/helper-new' } });
    keep({ missing });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain('worktree_missing');
    expect(missing.text).toContain('create');
    expect(fs.existsSync(path.join(worktrees, 'feat', 'helper-new'))).toBe(false);
    expect(projectWorktrees()).toBe(1);

    // ── 10. The window's preview says what a save would do ──
    const previewClone = await windowCheck('w9', 'Helper-tars');
    const previewNew = await windowCheck('w9', 'feat/helper-new');
    const previewOld = await windowCheck('w9', 'feat/backend');
    keep({ previewClone, previewNew, previewOld });
    expect(previewClone).toMatchObject({ outcome: 'existing', branchName: 'main' });
    expect(real(previewClone.worktreePath!)).toBe(real(clone));
    expect(previewNew).toMatchObject({ outcome: 'missing' });
    expect(previewOld).toMatchObject({ code: 'worktree_not_checkout' });

    // ── 11. The folders the field offers, each with its kind ──
    const listFolders = () => page.evaluate((project) => {
      const api = (window as unknown as { electronAPI: { agent: { worktreeFolders(p: string): Promise<Array<{ name: string; kind: string; branch?: string; usedBy: string[] }>> } } }).electronAPI;
      return api.agent.worktreeFolders(project);
    }, project);
    const folders = await listFolders();
    keep({ folders });
    expect(folders.map((f) => ({ name: f.name, kind: f.kind, branch: f.branch ?? null })).sort((x, y) => (x.name < y.name ? -1 : 1))).toEqual([
      { name: 'Helper-tars', kind: 'clone', branch: 'main' },
      { name: 'escape', kind: 'link', branch: null },
      { name: 'feat', kind: 'folder', branch: null },
      { name: 'feat/backend', kind: 'folder', branch: null },
    ]);

    // ── 2. The owner's clone, set by update_agent: taken as it is ──
    const taken = await lead('update_agent', { id: 'w9', worktree: { enabled: true, branchName: 'Helper-tars' } });
    keep({ taken, afterTaken: worktreeOf('w9') });
    expect(taken.isError, taken.text).toBe(false);
    expect(taken.text).toMatch(/as it is/);
    expect(taken.text).toMatch(/new conversation/);
    expect(real(String(worktreeOf('w9').worktreePath))).toBe(real(clone));
    expect(fs.readFileSync(path.join(clone, 'KEEP.txt'), 'utf8')).toBe('the owner\'s own file\n');
    expect(git(clone, ['rev-parse', 'HEAD'])).toBe(cloneHead);
    expect(fs.statSync(path.join(clone, '.git')).isDirectory()).toBe(true);
    expect(fs.existsSync(path.join(clone, 'node_modules'))).toBe(false);
    expect(projectWorktrees()).toBe(1);
    expect(branches()).toEqual(['main']);

    // ── 3, 4. Refused, and nothing written: no checkout's top, outside the project's .worktrees ──
    const settled = worktreeOf('w9');
    const notCheckout = await lead('update_agent', { id: 'w9', worktree: { enabled: true, branchName: 'feat/backend' } });
    const upAndOut = await lead('update_agent', { id: 'w9', worktree: { enabled: true, branchName: '../../outside', create: true } });
    const absolute = await lead('update_agent', { id: 'w9', worktree: { enabled: true, branchName: outside } });
    const throughLink = await lead('update_agent', { id: 'w9', worktree: { enabled: true, branchName: 'escape' } });
    keep({ notCheckout, upAndOut, absolute, throughLink });
    expect(notCheckout.isError).toBe(true);
    expect(notCheckout.text).toContain('worktree_not_checkout');
    for (const refused of [upAndOut, absolute, throughLink]) {
      expect(refused.isError, refused.text).toBe(true);
      expect(refused.text).toContain('worktree_outside');
    }
    expect(worktreeOf('w9')).toEqual(settled);
    expect(fs.readFileSync(path.join(oldFolder, 'notes.txt'), 'utf8')).toBe('april\n');
    expect(projectWorktrees()).toBe(1);

    // ── 5. Another project's agent ──
    const farBefore = worktreeOf('far');
    const otherProject = await lead('update_agent', { id: 'far', worktree: { enabled: true, branchName: 'Helper-tars' } });
    keep({ otherProject });
    expect(otherProject.isError).toBe(true);
    expect(otherProject.text).toContain('other_project');
    expect(worktreeOf('far')).toEqual(farBefore);

    // ── 7. A new worktree, asked for: made, and said ──
    const made = await lead('update_agent', { id: 'w9', worktree: { enabled: true, branchName: 'feat/helper-new', create: true } });
    keep({ made, afterMade: worktreeOf('w9') });
    expect(made.isError, made.text).toBe(false);
    expect(made.text).toMatch(/new git worktree/);
    const fresh = path.join(worktrees, 'feat', 'helper-new');
    expect(real(String(worktreeOf('w9').worktreePath))).toBe(real(fresh));
    expect(worktreeOf('w9').branchName).toBe('feat/helper-new');
    expect(projectWorktrees()).toBe(2);
    expect(branches()).toEqual(['feat/helper-new', 'main']);

    // ── 8. Its next start runs in that folder, on a new session ──
    expect((await lead('start_agent', { id: 'w9', prompt: 'first task in the new worktree' })).isError).toBe(false);
    await expect.poll(() => launches().filter((l) => l.agent === 'w9').length, { timeout: 60_000 }).toBe(1);
    const first = launches().filter((l) => l.agent === 'w9')[0];
    expect(real(first.cwd!)).toBe(real(fresh));
    expect(first.resume).toBeNull();

    // ── 6. Changed while its CLI works: refused, the CLI untouched ──
    const busy = await lead('update_agent', { id: 'w9', worktree: { enabled: true, branchName: 'Helper-tars' } });
    const busyWindow = await windowUpdate({ id: 'w9', worktree: { enabled: true, branchName: 'Helper-tars' } });
    keep({ busy, busyWindow, afterBusy: worktreeOf('w9') });
    expect(busy.isError).toBe(true);
    expect(busy.text).toContain('cli_running');
    expect(busyWindow).toMatchObject({ success: false, code: 'cli_running' });
    expect(real(String(worktreeOf('w9').worktreePath))).toBe(real(fresh));
    expect(alive(first.pid)).toBe(true);

    // ── 8 again. Stopped, moved back to the clone: its next start runs there, on a new session ──
    expect((await lead('stop_agent', { id: 'w9', reason: 'moving it to its clone' })).isError).toBe(false);
    await expect.poll(() => alive(first.pid), { timeout: 30_000 }).toBe(false);
    const back = await lead('update_agent', { id: 'w9', worktree: { enabled: true, branchName: 'Helper-tars' } });
    keep({ back });
    expect(back.isError, back.text).toBe(false);
    expect(back.text).toMatch(/as it is/);
    expect((await lead('start_agent', { id: 'w9', prompt: 'second task in the clone' })).isError).toBe(false);
    await expect.poll(() => launches().filter((l) => l.agent === 'w9').length, { timeout: 60_000 }).toBe(2);
    const second = launches().filter((l) => l.agent === 'w9')[1];
    expect(real(second.cwd!)).toBe(real(clone));
    expect(second.resume).toBeNull();
    expect((await lead('stop_agent', { id: 'w9', reason: 'taking its worktree away' })).isError).toBe(false);
    await expect.poll(() => alive(second.pid), { timeout: 30_000 }).toBe(false);

    // ── 9. Taken away: no worktree, nothing deleted ──
    const away = await lead('update_agent', { id: 'w9', worktree: { enabled: false } });
    keep({ away, afterAway: worktreeOf('w9') });
    expect(away.isError, away.text).toBe(false);
    expect(worktreeOf('w9')).toEqual({ worktreePath: null, branchName: null });
    expect(fs.existsSync(path.join(clone, 'KEEP.txt'))).toBe(true);
    expect(fs.existsSync(fresh)).toBe(true);
    expect(projectWorktrees()).toBe(2);
    const foldersAfter = await listFolders();
    keep({ foldersAfter });
    expect(foldersAfter.find((f) => f.name === 'feat/helper-new')).toMatchObject({ kind: 'worktree', branch: 'feat/helper-new', usedBy: [] });

    // ── 10. The window, through the same function: the clone taken as it is, said so ──
    const byWindow = await windowUpdate({ id: 'w9', worktree: { enabled: true, branchName: 'Helper-tars' } });
    keep({ byWindow, afterWindow: worktreeOf('w9'), launches: launches() });
    expect(byWindow).toMatchObject({ success: true, worktree: { outcome: 'existing', branchName: 'main' } });
    expect(real(String(worktreeOf('w9').worktreePath))).toBe(real(clone));
    expect(git(clone, ['rev-parse', 'HEAD'])).toBe(cloneHead);
    expect(projectWorktrees()).toBe(2);

    // ── 13. Deleted, the agent leaves the folder it took ──
    const removed = await page.evaluate(() => {
      const api = (window as unknown as { electronAPI: { agent: { remove(id: string): Promise<unknown> } } }).electronAPI;
      return api.agent.remove('w9');
    }) as { success: boolean; worktreeKept?: string; savedTo?: string };
    keep({ removed });
    expect(removed.success).toBe(true);
    expect(removed.worktreeKept).toMatch(/Tars did not make it/);
    expect(removed.savedTo).toBeUndefined();
    expect(fs.readFileSync(path.join(clone, 'KEEP.txt'), 'utf8')).toBe('the owner\'s own file\n');
    expect(git(clone, ['rev-parse', 'HEAD'])).toBe(cloneHead);
    expect(branches()).toEqual(['feat/helper-new', 'main']);
  } finally {
    for (const server of servers) server.kill();
    await app.close();
    if (fs.existsSync(launchesFile)) fs.copyFileSync(launchesFile, test.info().outputPath('launches.jsonl'));
    for (const l of fs.existsSync(launchesFile) ? fs.readFileSync(launchesFile, 'utf8').trim().split('\n').filter(Boolean).map((x) => JSON.parse(x) as Launch) : []) {
      if (alive(l.pid)) process.kill(l.pid, 'SIGKILL');
    }
    await removeHome(home);
  }
});
