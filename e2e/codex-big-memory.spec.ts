import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { launchSandboxed, recordValues, removeHome, stepShot } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * A codex agent starts with its task in a project whose memory is large (B1 of 18/12, Tars-QA-2's
 * reports/canary-backend8-500-1812.md). A CLI with no SessionStart hook gets the project's memory in its prompt,
 * which is its command line; every `.md` of the memory folder went in, each cut at 4000 characters, nothing cut in
 * total. 1077 files made 2.6 MB, past ARG_MAX: posix_spawnp failed (E2BIG), and the local API answered a bare 500 to
 * every delegate_task to a codex agent without a terminal.
 *
 * The real app on a sandbox HOME; the project's memory folder, under the sandbox's ~/.claude/projects, holds a
 * MEMORY.md and 300 files of 4000 characters (1.2 MB). Cody is a codex worker with no terminal, codex being
 * e2e/fake-codex.mjs; Lead, the project's orchestrator, calls delegate_task through the real mcp-orchestrator with its
 * own identity. Asserted:
 * 1. the task reaches Cody and its turn ends: delegate_task answers with Cody's own answer, read from codex's log;
 * 2. the prompt codex was started with carries the memory block, MEMORY.md first, with the line that counts the files
 *    left out and says where they are, and it fits Windows's command line (32766 characters) with room.
 * Red on 17e73c6ebc, codex never starts: on macOS posix_spawn refuses the command and delegate_task answers "Internal
 * server error" (Tars-QA-2's measurement); on Linux node-pty forks first, and the task "never started: its CLI exited
 * as it started; it wrote: execvp(3) failed.: Argument list too long." (run b5-b1mem-2, pass W-big, 18/12).
 * The artefact: values.json (the answer, the prompt's length, its memory block's head and tail) and the screenshot.
 */

const LEAD = 'dddd4444-0000-4000-8000-0000000000e4';
const CODY = 'eeee5555-0000-4000-8000-0000000000e5';
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
type Reply = { result?: { content?: Array<{ text?: string }>; isError?: boolean }; error?: unknown };

test('a codex agent starts with its task in a project with a large memory', async () => {
  test.setTimeout(3 * 60_000);
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-codex-big-memory-')));
  const project = path.join(home, 'projects', 'big');
  const dir = path.join(home, '.tars');
  const bin = path.join(home, 'bin');
  const memoryDir = path.join(home, '.claude', 'projects', project.replace(/[^a-zA-Z0-9]/g, '-'), 'memory');
  for (const d of [project, dir, bin, memoryDir, path.join(home, '.codex')]) fs.mkdirSync(d, { recursive: true });
  execFileSync('git', ['init', '-q', project]);
  fs.writeFileSync(path.join(memoryDir, 'MEMORY.md'), '# Index\n\nINDEX-OF-THE-BIG-PROJECT\n');
  for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(memoryDir, `note_${String(i).padStart(4, '0')}.md`), `NOTE-${i}-`.padEnd(4000, 'x'));

  const codexLog = path.join(home, 'codex.jsonl');
  const codex = path.join(bin, 'codex');
  fs.writeFileSync(codex, `#!${process.execPath}\nprocess.env.FAKE_CODEX_LOG = ${JSON.stringify(codexLog)};\nimport(${JSON.stringify(path.resolve('e2e', 'fake-codex.mjs'))});\n`, { mode: 0o755 });
  const entries = () => (fs.existsSync(codexLog) ? fs.readFileSync(codexLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []) as Array<Record<string, unknown>>;

  const at = '2026-12-18T08:00:00.000Z';
  const agent = (id: string, name: string, role: string, extra: Record<string, unknown>) => ({
    id, name, character: 'robot', status: 'idle', role, projectPath: project, skills: [], createdAt: at, lastActivity: at, ...extra,
  });
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([
    agent(LEAD, 'Lead', 'orchestrator', { provider: 'claude', permissionMode: 'normal' }),
    agent(CODY, 'Cody', 'worker', { provider: 'codex', permissionMode: 'auto' }),
  ], null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', cliPaths: { codex } }, null, 2));

  const port = apiPort(31688);
  const dist = path.resolve('electron', 'dist');
  const values: Record<string, unknown> = { memoryFiles: fs.readdirSync(memoryDir).length };
  const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };
  let app: ElectronApplication | undefined;
  let mcp: ChildProcessWithoutNullStreams | undefined;
  try {
    app = await launchSandboxed(electron, home, { env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: port, DOROTHY_E2E: '1' } });
    const appLog = test.info().outputPath('app.log');
    app.process().stdout?.on('data', (d) => fs.appendFileSync(appLog, d));
    app.process().stderr?.on('data', (d) => fs.appendFileSync(appLog, d));
    const page = await app.firstWindow();
    await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });

    const identity = await app.evaluate((_e, { dist, lead }) => {
      const tokens = process.mainModule!.require(`${dist}/core/agent-tokens.js`);
      return { token: tokens.mintRunToken(lead).token as string, instance: tokens.tarsInstanceId() as string };
    }, { dist, lead: LEAD });
    mcp = spawn(process.execPath, [path.resolve('mcp-orchestrator', 'dist', 'bundle.js')], {
      env: { PATH: process.env.PATH ?? '', HOME: home, CLAUDE_MGR_API_URL: `http://127.0.0.1:${port}`, CLAUDE_MGR_API_TOKEN: identity.token, CLAUDE_AGENT_ID: LEAD, CLAUDE_PROJECT_PATH: project, TARS_INSTANCE_ID: identity.instance },
    });
    const replies = new Map<number, (msg: Reply) => void>();
    let buffered = '';
    mcp.stdout.on('data', (chunk) => {
      buffered += chunk;
      for (let nl = buffered.indexOf('\n'); nl >= 0; nl = buffered.indexOf('\n')) {
        const line = buffered.slice(0, nl); buffered = buffered.slice(nl + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (typeof msg.id === 'number') replies.get(msg.id)?.(msg);
      }
    });
    mcp.on('exit', () => { for (const [, r] of replies) r({ error: 'mcp-orchestrator exited' }); replies.clear(); });
    let nextId = 1;
    const rpc = (method: string, params: unknown) => new Promise<Reply>((resolve) => { const id = nextId++; replies.set(id, resolve); mcp!.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); });
    await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } });
    mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

    // 1. The task reaches Cody, and its turn ends.
    const nonce = randomBytes(4).toString('hex');
    const reply = await Promise.race([
      rpc('tools/call', { name: 'delegate_task', arguments: { id: CODY, prompt: `ECHO e${nonce}`, timeoutSeconds: 90 } }),
      sleep(120_000).then(() => ({ error: 'delegate_task gave no answer in 120 s' }) as Reply),
    ]);
    const delegated = { text: reply.result?.content?.map(c => c.text ?? '').join('\n') ?? JSON.stringify(reply.error), isError: !!reply.result?.isError || !!reply.error };
    const launch = entries().find(e => e.launch && Array.isArray(e.argv) && !(e.argv as string[]).includes('--help'));
    const argv = (launch?.argv as string[] | undefined) ?? [];
    const prompt = argv.find(a => a.includes('<project-memory>')) ?? '';
    const block = prompt.slice(prompt.indexOf('<project-memory>'), prompt.indexOf('</project-memory>') + '</project-memory>'.length);
    keep({
      delegated, launched: !!launch, promptLength: prompt.length, blockLength: block.length,
      blockHead: block.slice(0, 400), blockTail: block.slice(-600), turns: entries().filter(e => e.turn).length,
    });
    expect.soft(delegated.isError, `delegate_task failed: ${delegated.text}`).toBe(false);
    expect.soft(delegated.text, "Cody's answer never came back").toContain(`echo e${nonce}`);

    // 2. The memory block in codex's prompt: bounded, MEMORY.md first, the rest counted and pointed to.
    expect.soft(launch, 'codex was never started').toBeTruthy();
    expect.soft(block, 'no memory block in the prompt').toContain('INDEX-OF-THE-BIG-PROJECT');
    expect.soft(block.indexOf('## Project memory: MEMORY.md'), 'MEMORY.md is not first').toBeLessThan(block.indexOf('## Project memory: note_'));
    expect.soft(block, 'the files left out are not said').toMatch(/## Project memory: \d+ more files not included here/);
    expect.soft(block, 'nor where they are').toContain(memoryDir);
    expect.soft(prompt.length, "codex's prompt does not fit Windows's command line").toBeLessThan(32766 - 4000);

    await stepShot(page, 'codex-big-memory');
  } finally {
    mcp?.kill();
    await app?.close();
    await sleep(500);
    await removeHome(home);
  }
});
