import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { launchSandboxed, recordValues, removeHome, writeNodeCli } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * Whoever leads a project knows its team from its first turn, on a CLI that has no session hook to learn it from
 * (BAC-890, a team's trial of 2026-12-16: a Codex lead was never given an id but its own, handed the task to itself, then
 * wrote a teammate's name and read "Agent not found").
 *
 * The real app on a sandbox HOME. Codex, Antigravity and Qwen Code each lead a project of two workers; their CLIs are stand-ins
 * that record their command line and what is typed into them. The lead's tools are the real orchestrator MCP server,
 * with the identity Tars hands that lead.
 *
 * Asserted, for each (for Qwen Code, 1 alone: its stand-in runs none of the hooks Tars waits for before it types to it):
 * 1. started from the window with a task, what it starts on names every teammate with its id, role and CLI, once, and
 *    nobody of the other project;
 * 2. started again with no task, as a resume or a restart is, its first message carries the same team;
 * 3. delegate_task with its own id answers at once that the id is its own, with its team's ids, and types nothing;
 * 4. delegate_task with a teammate's exact name reaches that teammate, and no one else;
 * 5. a name of the other project is refused in the words for a name nobody has.
 * Red on decf4be54f: 1, 2, 3, 4 and 5.
 * The artefact: values.json (what each lead started on, the tools' answers, what each worker was typed), the app's trace
 * with E2E_TRACE=on.
 */

/** A CLI that stays up: it logs its command line, then every message typed into it, at its Enter. */
const STAND_IN = (log: string) => String.raw`
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
const kind = path.basename(process.argv[1]);
const log = (entry) => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ agent: process.env.CLAUDE_AGENT_ID || null, ...entry }) + '\n');
// What Tars asks a CLI before it starts it: answered, and no launch.
if (args[0] === 'login') { process.stdout.write('Logged in using ChatGPT\n'); process.exit(0); }
if (args[0] === 'models') { process.stdout.write('Error: Please sign in to view available models.\n'); process.exit(1); }
if (args.includes('--help') || args.includes('-h')) { process.stdout.write('Usage: [OPTIONS] [PROMPT]\n  -c, --config <key=value>\n  -m, --model <MODEL>\n  -s, --sandbox <MODE>\n  -a, --ask-for-approval <POLICY>\n      --add-dir <DIR>\n'); process.exit(0); }
if (args.includes('--version') || args.includes('-V')) { process.stdout.write('0.163.0\n'); process.exit(0); }
log({ argv: args });
// The opencode worker draws its bar and writes its turns in its database, where Tars reads them.
const db = kind === 'opencode' ? require(${JSON.stringify(path.resolve('e2e', 'opencode-db.cjs'))}) : null;
let chain = Promise.resolve();
const answer = (prompt) => {
  if (!db) return;
  chain = chain.then(() => new Promise((resolve) => {
    db.beginTurn(prompt);
    setTimeout(() => { db.endTurn('opencode stand-in answer'); resolve(); }, 80);
  }));
};
if (kind === 'opencode') {
  process.stdout.write('\n  ' + path.basename(process.cwd()) + '  tab agents  ctrl+p commands\n');
  const promptAt = args.indexOf('--prompt');
  if (promptAt >= 0 && args[promptAt + 1]) answer(args[promptAt + 1]);
}
let typed = '';
let pasting = false;
process.stdin.setRawMode(true);
process.stdin.on('data', (chunk) => {
  let data = String(chunk);
  if (kind !== 'opencode') {
    for (const ch of data) {
      if (ch === '\r') { log({ typed }); typed = ''; } else typed += ch;
    }
    return;
  }
  while (data.length) {
    if (pasting) {
      const end = data.indexOf('\x1b[201~');
      if (end === -1) { typed += data; data = ''; } else { typed += data.slice(0, end); data = data.slice(end + 6); pasting = false; }
      continue;
    }
    const start = data.indexOf('\x1b[200~');
    const keys = start === -1 ? data : data.slice(0, start);
    data = start === -1 ? '' : data.slice(start + 6);
    if (start !== -1) pasting = true;
    for (const ch of keys) {
      if (ch === '\r') { log({ typed }); if (typed.trim()) answer(typed); typed = ''; } else typed += ch;
    }
  }
});
process.stdin.resume();
process.stdout.write('\r\n > \r\n\r\n  Gemini 4 Neon (High)\r\n');
`;

type Entry = { agent: string | null; argv?: string[]; typed?: string };
type Api = { electronAPI: { agent: {
  start(p: { id: string; prompt: string }): Promise<unknown>;
  stop(id: string): Promise<unknown>;
  get(id: string): Promise<{ status: string } | null>;
} } };

const TEAM = '## Your team';

const BINARY = { codex: 'codex', antigravity: 'agy', 'qwen-code': 'qwen' } as const;
const PORT = { codex: 31551, antigravity: 31553, 'qwen-code': 31555 } as const;

for (const provider of ['codex', 'antigravity', 'qwen-code'] as const) {
  test(`a ${provider} lead starts with its team in front of it, and can reach it`, async () => {
    test.setTimeout(240_000);
    const home = fs.mkdtempSync(path.join(os.tmpdir(), `dorothy-e2e-team-${provider}-`));
    const project = path.join(home, 'projects', 'demo');
    const other = path.join(home, 'projects', 'other');
    const dir = path.join(home, '.tars');
    const bin = path.join(home, 'bin');
    for (const d of [project, other, dir, bin]) fs.mkdirSync(d, { recursive: true });
    const standInLog = path.join(home, 'stand-in.jsonl');
    const cli = writeNodeCli(path.join(bin, BINARY[provider]), STAND_IN(standInLog));
    const worker = writeNodeCli(path.join(bin, 'opencode'), STAND_IN(standInLog));
    const agent = (id: string, name: string, role: string, of: string, cliOf: string, cliPath: string) => ({
      id, name, character: 'robot', provider: cliOf, cliPath, status: 'idle', role, projectPath: of, skills: [], permissionMode: 'normal',
      createdAt: '2026-12-16T08:00:00.000Z', lastActivity: '2026-12-16T08:00:00.000Z',
    });
    fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([
      agent('lead-1', 'Lead', 'orchestrator', project, provider, cli),
      agent('builder-1', 'Builder', 'worker', project, 'opencode', worker), agent('checker-1', 'Checker', 'worker', project, 'opencode', worker),
      agent('away-1', 'Elsewhere', 'worker', other, 'opencode', worker),
    ], null, 2));
    fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project, other]));
    fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
    fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({
      autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', cliPaths: { additionalPaths: [bin] },
    }));
    const port = apiPort(PORT[provider]);
    const dist = path.resolve('electron', 'dist');
    const values: Record<string, unknown> = { provider };
    const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };
    const entries = (): Entry[] => (fs.existsSync(standInLog) ? fs.readFileSync(standInLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
    const launches = (id: string) => entries().filter((e) => e.argv && e.agent === id).map((e) => e.argv!.join('\n'));
    const typedTo = (id: string) => entries().filter((e) => typeof e.typed === 'string' && e.agent === id).map((e) => e.typed!.replace(/\x1b\[20[01]~/g, ''));
    /** The team as the lead must read it: each teammate once, with its id, role and CLI, and nobody else's. */
    const namesTheTeam = (text: string, what: string) => {
      expect.soft(text.split(TEAM).length - 1, `${what}: the team, once`).toBe(1);
      expect.soft(text, what).toContain('- "Builder" (id: builder-1): worker, CLI: opencode');
      expect.soft(text, what).toContain('- "Checker" (id: checker-1): worker, CLI: opencode');
      expect.soft(text, what).not.toContain('away-1');
      expect.soft(text, what).not.toContain('Elsewhere');
    };

    const app: ElectronApplication = await launchSandboxed(electron, home, {
      env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: port, DOROTHY_E2E: '1', CODEX_HOME: '' },
    });
    let mcp: ChildProcessWithoutNullStreams | undefined;
    try {
      const page = await app.firstWindow();
      await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => !!(window as unknown as Partial<Api>).electronAPI);
      const start = (id: string, prompt: string) => page.evaluate((p) => (window as unknown as Api).electronAPI.agent.start(p), { id, prompt });

      // 1. Started with a task: in its command line, or typed into its field, whichever this CLI takes.
      await start('lead-1', 'FIRST>> plan the parser');
      const seen = () => [...launches('lead-1'), ...typedTo('lead-1')].join('\n');
      await expect.poll(seen, { timeout: 60_000, message: 'the lead got its first task' }).toContain('FIRST>> plan the parser');
      const first = seen();
      keep({ first });
      namesTheTeam(first, 'what the lead starts on');
      if (provider === 'qwen-code') return;

      // 2. Stopped, then started with no task: the team comes with the first message.
      await page.evaluate((id) => (window as unknown as Api).electronAPI.agent.stop(id), 'lead-1');
      const before = entries().length;
      const launched = launches('lead-1').length;
      await start('lead-1', '');
      await expect.poll(() => launches('lead-1').length, { timeout: 60_000, message: 'the lead started again' }).toBeGreaterThan(launched);

      const identity = await app.evaluate((_e, { dist }) => {
        const tokens = process.mainModule!.require(`${dist}/core/agent-tokens.js`);
        return { lead: tokens.mintRunToken('lead-1').token as string, builder: tokens.mintRunToken('builder-1').token as string, instance: tokens.tarsInstanceId() as string };
      }, { dist });
      const said = await fetch(`http://127.0.0.1:${port}/api/agents/lead-1/dispatch`, {
        method: 'POST', headers: { Authorization: `Bearer ${identity.builder}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ message: 'SECOND>> the parser is written' }),
      });
      expect.soft(said.status, await said.clone().text()).toBe(200);
      const since = () => entries().slice(before).filter((e) => e.agent === 'lead-1').map((e) => e.typed?.replace(/\x1b\[20[01]~/g, '') ?? e.argv!.join('\n')).join('\n');
      await expect.poll(since, { timeout: 60_000, message: 'the lead got its first message' }).toContain('SECOND>> the parser is written');
      const second = since();
      keep({ second });
      namesTheTeam(second, 'what the lead reads after a start with no task');

      // 3 to 5. Its own tools, as its CLI calls them.
      mcp = spawn(process.execPath, [path.resolve('mcp-orchestrator', 'dist', 'bundle.js')], {
        env: {
          PATH: process.env.PATH ?? '', HOME: home, CLAUDE_MGR_API_URL: `http://127.0.0.1:${port}`, CLAUDE_MGR_API_TOKEN: identity.lead,
          CLAUDE_AGENT_ID: 'lead-1', CLAUDE_PROJECT_PATH: project, TARS_INSTANCE_ID: identity.instance,
        },
      });
      type Reply = { result?: { content?: Array<{ text?: string }>; isError?: boolean }; error?: unknown };
      const replies = new Map<number, (msg: Reply) => void>();
      let buffered = '';
      mcp.stdout.on('data', (chunk) => {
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
      const rpc = (method: string, params: unknown) => new Promise<Reply>((resolve) => {
        const id = nextId++;
        replies.set(id, resolve);
        mcp!.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
      await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } });
      mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
      /** The tool's answer, and how long it took: a task to oneself used to wait for the turn that waited for it. */
      const delegate = async (id: string, prompt: string) => {
        const asked = Date.now();
        const reply = await rpc('tools/call', { name: 'delegate_task', arguments: { id, prompt, timeoutSeconds: 10 } });
        return { text: reply.result?.content?.map((c) => c.text ?? '').join('\n') ?? JSON.stringify(reply.error), isError: !!reply.result?.isError || !!reply.error, ms: Date.now() - asked };
      };

      const toItself = await delegate('lead-1', 'ITSELF>> write the parser');
      keep({ toItself });
      expect.soft(toItself.isError, toItself.text).toBe(true);
      expect.soft(toItself.text).toContain('is you');
      expect.soft(toItself.text).toContain('"Builder" (builder-1)');
      expect.soft(toItself.ms, 'answered at once').toBeLessThan(5_000);

      const away = await delegate('Elsewhere', 'AWAY>> write the parser');
      const nobody = await delegate('Nobody', 'AWAY>> write the parser');
      keep({ away, nobody });
      expect.soft(away.isError, away.text).toBe(true);
      expect.soft(away.text).toContain('"Builder" (builder-1)');
      expect.soft(away.text, 'nothing says the name exists elsewhere').toBe(nobody.text);

      const byName = await delegate('Builder', 'BYNAME>> write the parser');
      keep({ byName });
      expect.soft(byName.text, byName.text).not.toContain('Agent not found');
      await expect.poll(() => [...launches('builder-1'), ...typedTo('builder-1')].join('\n'), { timeout: 60_000, message: 'the builder got the task' }).toContain('BYNAME>> write the parser');
      keep({ entries: entries() });
      expect.soft(JSON.stringify(entries())).not.toContain('AWAY>>');
      expect.soft(JSON.stringify(entries())).not.toContain('ITSELF>>');
      expect.soft(launches('checker-1')).toHaveLength(0);
    } finally {
      mcp?.kill();
      await app.close();
      if (fs.existsSync(standInLog)) fs.copyFileSync(standInLog, test.info().outputPath('stand-in.jsonl'));
      await removeHome(home);
    }
  });
}
