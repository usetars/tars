import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { launchSandboxed, recordValues, removeHome } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * An agent writes memory in its own project only (BAC-893, row 8 of the 2.1.0 matrix): in the real app, with the
 * agent's own token, the way its CLI's memory server reaches Tars.
 *
 * The real app on a sandbox HOME, and the real memory MCP server (mcp-memory/dist/bundle.js) run with the identity
 * Tars hands worker `w` of project `harbor`, spoken to over stdio as a CLI speaks to it. Asserted:
 * 1. memory_write with no project lands in harbor's memory, under ~/.claude/projects, and memory_read reads it back;
 * 2. memory_write naming the other project (`lighthouse`) is refused, and nothing is written in lighthouse's memory;
 * 3. the same call made straight to the API with w's token is a 403, and nothing is written there either;
 * 4. memory_write to Hermes is refused by the tool itself (it offers the project only), and so is the API (403).
 * Red on a0869fb3d8: 2 and 3 write in lighthouse's memory, 4 reaches Hermes.
 * The artefact: values.json (every answer, and the memory files found).
 */

test('an agent writes memory in its own project only, in the real app', async () => {
  test.setTimeout(180_000);
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-memory-own-')));
  const harbor = path.join(home, 'projects', 'harbor');
  const lighthouse = path.join(home, 'projects', 'lighthouse');
  const dir = path.join(home, '.tars');
  for (const d of [harbor, lighthouse, dir]) fs.mkdirSync(d, { recursive: true });
  const at = '2026-12-17T08:00:00.000Z';
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([
    { id: 'w', name: 'Harbor Worker', character: 'robot', provider: 'claude', status: 'idle', role: 'worker', projectPath: harbor, skills: [], permissionMode: 'normal', createdAt: at, lastActivity: at },
  ]));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([harbor, lighthouse]));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9' }));
  const port = apiPort(31677);
  const dist = path.resolve('electron', 'dist');
  const values: Record<string, unknown> = { home };
  /** Every memory file under the sandbox's ~/.claude/projects, by path, with its text. */
  const memories = (): Record<string, string> => {
    const out: Record<string, string> = {};
    const walk = (d: string) => {
      if (!fs.existsSync(d)) return;
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p); else out[path.relative(home, p)] = fs.readFileSync(p, 'utf8');
      }
    };
    walk(path.join(home, '.claude', 'projects'));
    return out;
  };
  const folderOf = (project: string) => project.replace(/[^a-zA-Z0-9]/g, '-');
  const memoryOf = (project: string) => Object.entries(memories()).filter(([p]) => p.includes(`${path.sep}${folderOf(project)}${path.sep}memory${path.sep}`)).map(([, t]) => t).join('\n');

  const app: ElectronApplication = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: port, DOROTHY_E2E: '1' },
  });
  let mcp: ChildProcessWithoutNullStreams | undefined;
  try {
    const page = await app.firstWindow();
    await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
    const identity = await app.evaluate((_e, { dist }) => {
      const tokens = process.mainModule!.require(`${dist}/core/agent-tokens.js`);
      return { token: tokens.mintRunToken('w').token as string, instance: tokens.tarsInstanceId() as string };
    }, { dist });
    const token = identity.token;
    mcp = spawn(process.execPath, [path.resolve('mcp-memory', 'dist', 'bundle.js')], {
      env: { PATH: process.env.PATH ?? '', HOME: home, CLAUDE_MGR_API_URL: `http://127.0.0.1:${port}`, CLAUDE_MGR_API_TOKEN: token, CLAUDE_AGENT_ID: 'w', CLAUDE_PROJECT_PATH: harbor, TARS_INSTANCE_ID: identity.instance },
    });
    const replies = new Map<number, (msg: Record<string, unknown>) => void>();
    let buffered = '';
    mcp.stdout.on('data', (chunk) => {
      buffered += chunk;
      for (let nl = buffered.indexOf('\n'); nl >= 0; nl = buffered.indexOf('\n')) {
        const line = buffered.slice(0, nl);
        buffered = buffered.slice(nl + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (typeof msg.id === 'number') replies.get(msg.id)?.(msg);
      }
    });
    let nextId = 1;
    const rpc = (method: string, params: unknown) => new Promise<Record<string, unknown>>((resolve) => {
      const id = nextId++;
      replies.set(id, resolve);
      mcp!.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
    await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } });
    mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    const tool = async (args: Record<string, unknown>, name = 'memory_write') => {
      const reply = await rpc('tools/call', { name, arguments: args });
      const result = reply.result as { content?: Array<{ text?: string }>; isError?: boolean } | undefined;
      return { text: result?.content?.map((c) => c.text ?? '').join('\n') ?? JSON.stringify(reply.error), isError: !!result?.isError || !!reply.error };
    };
    const api = async (body: Record<string, unknown>) => {
      const res = await fetch(`http://127.0.0.1:${port}/api/memory/write`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}`, 'X-Tars-Caller-Id': 'w', 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    };

    values.own = await tool({ content: 'NOTE-HARBOR the parser is in src/parse.ts' });
    values.readBack = await tool({}, 'memory_read');
    values.otherByTool = await tool({ content: 'NOTE-OTHER-TOOL', project_path: lighthouse });
    values.otherByApi = await api({ content: 'NOTE-OTHER-API', project_path: lighthouse });
    values.hermesByTool = await tool({ content: 'NOTE-HERMES-TOOL', to: ['hermes'] });
    values.hermesByApi = await api({ content: 'NOTE-HERMES-API', to: ['hermes'] });
    values.memories = memories();
    recordValues(values);

    expect(memoryOf(harbor), '1. its own project').toContain('NOTE-HARBOR');
    expect((values.readBack as { text: string }).text, '1. read back').toContain('NOTE-HARBOR');
    expect((values.otherByTool as { text: string }).text, '2. refused, and why').toMatch(/own project/);
    expect((values.otherByApi as { status: number }).status, '3. the API with its token').toBe(403);
    expect(memoryOf(lighthouse), '2 and 3. nothing in the other project').toBe('');
    expect(Object.values(memories()).join('\n'), 'nothing anywhere').not.toMatch(/NOTE-OTHER|NOTE-HERMES/);
    expect((values.hermesByTool as { isError: boolean }).isError, '4. the tool offers the project only').toBe(true);
    expect((values.hermesByApi as { status: number }).status, '4. the API refuses Hermes').toBe(403);
  } finally {
    recordValues(values);
    mcp?.kill();
    await app.close().catch(() => undefined);
    await removeHome(home);
  }
});
