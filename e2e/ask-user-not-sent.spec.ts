import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { launchSandboxed, recordValues, removeHome } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';
import { startFakeRelay } from '../__tests__/fixtures/fake-tars-relay';

/**
 * A question to the user that Hermes does not take (BAC-1093): the agent that asked knows at once, and why.
 *
 * The real app on a sandbox HOME, one orchestrator whose CLI is a stand-in that records what is typed into it, the real
 * orchestrator MCP server run with that agent's own terminal token, and a stand-in of the user's Hermes on this machine.
 * Asserted, in order:
 * a. Hermes drops every connection: ask_user answers within 15 s that the question is not confirmed as sent, and why;
 * b. Hermes answers again: the question goes once, by Tars's own rounds, and the agent is told once that it has gone;
 * c. the user's reply is typed once, and a second reply is not typed;
 * d. with Hermes answering, the next question is said to be asked, and no notice follows its answer;
 * e. relay.log names the question by its id, and holds neither its words nor the token.
 * Red on the train before it (e7bd851ce9): a. "Asked the user on Telegram".
 * The artefact: values.json (the tool's answers and how long each took, what Hermes received, what was typed, the log).
 */

type Reply = { result?: { content?: Array<{ text?: string }> }; error?: unknown };
type Api = { electronAPI: { agent: { start(p: { id: string; prompt: string }): Promise<unknown>; list(): Promise<Array<{ id: string; cliRunning?: boolean }>> } } };

/** ask_user of the MCP server Tars gives that agent's CLI. */
function askUserAs(env: Record<string, string>) {
  const mcp: ChildProcessWithoutNullStreams = spawn(process.execPath, [path.resolve('mcp-orchestrator', 'dist', 'bundle.js')], { env: { PATH: process.env.PATH ?? '', ...env } });
  const waiting = new Map<number, (msg: Reply) => void>();
  let buffered = '';
  mcp.stdout.on('data', (chunk) => {
    const lines = (buffered + chunk).split('\n');
    buffered = lines.pop() ?? '';
    for (const line of lines.filter((l) => l.trim())) { const msg = JSON.parse(line); waiting.get(msg.id)?.(msg); }
  });
  let nextId = 1;
  const say = (msg: object) => mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
  const rpc = (method: string, params: unknown) => new Promise<Reply>((resolve) => { const id = nextId++; waiting.set(id, resolve); say({ id, method, params }); });
  const ready = rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } }).then(() => say({ method: 'notifications/initialized' }));
  return {
    kill: () => mcp.kill(),
    async ask(question: string) {
      await ready;
      const from = Date.now();
      const reply = await rpc('tools/call', { name: 'ask_user', arguments: { question } });
      return { said: reply.result?.content?.map((c) => c.text ?? '').join('\n') ?? JSON.stringify(reply.error), ms: Date.now() - from };
    },
  };
}

test('an agent knows at once that its question to the user did not go, and once that it has gone after all', async () => {
  test.setTimeout(240_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-ask-'));
  const project = path.join(home, 'projects', 'alpha');
  const dir = path.join(home, '.tars');
  for (const d of [project, dir]) fs.mkdirSync(d, { recursive: true });
  const received = path.join(home, 'lead.received');
  const typed = () => (fs.existsSync(received) ? fs.readFileSync(received, 'utf8') : '');
  const times = (needle: string) => typed().split(needle).length - 1;
  const cli = path.join(home, 'claude-stand-in.cjs');
  fs.writeFileSync(cli, [
    `#!${process.execPath}`,
    'if (process.stdin.isTTY) process.stdin.setRawMode(true);',
    `process.stdin.on('data', d => require('fs').appendFileSync(${JSON.stringify(received)}, d));`,
    "process.stdout.write('stand-in ready\\n');", '',
  ].join('\n'), { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([{
    id: 'lead', name: 'Lead', character: 'robot', provider: 'claude', status: 'idle', role: 'orchestrator', projectPath: project, skills: [],
    permissionMode: 'auto', cliPath: cli, createdAt: '2026-12-01T08:00:00.000Z', lastActivity: '2026-12-01T08:00:00.000Z',
  }]));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9' }));
  const hermes = await startFakeRelay('e2e-hermes-token');
  hermes.mode = 'down';
  const port = apiPort(31461);
  const dist = path.resolve('electron', 'dist');
  const values: Record<string, unknown> = {};
  const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };
  const questions = () => hermes.sends.filter((s) => s.kind === 'question');

  const app: ElectronApplication = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: port, DOROTHY_E2E: '1' },
  });
  let lead: ReturnType<typeof askUserAs> | undefined;
  try {
    const page = await app.firstWindow();
    await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window as unknown as Partial<Api>).electronAPI);
    await page.evaluate(() => (window as unknown as Api).electronAPI.agent.start({ id: 'lead', prompt: '' }));
    await expect.poll(async () => (await page.evaluate(() => (window as unknown as Api).electronAPI.agent.list())).find((a) => a.id === 'lead')?.cliRunning ?? false, { timeout: 30_000 }).toBe(true);
    const ids = await app.evaluate((_e, { dist, port, token }) => {
      const req = process.mainModule!.require;
      req(`${dist}/services/hermes-config.js`).writeHermesConnection({ mode: 'local', localPort: port, authMode: 'token', token });
      const tokens = req(`${dist}/core/agent-tokens.js`);
      // The stand-in tells Tars nothing: its session registered and at rest, as a Claude Code's at its prompt.
      Object.assign(req(`${dist}/core/agent-manager.js`).agents.get('lead'), { sessionRegisteredAt: new Date().toISOString(), currentSessionId: 'sess-lead', status: 'idle' });
      return { token: tokens.terminalTokenOf('lead') as string, instance: tokens.tarsInstanceId() as string };
    }, { dist, port: hermes.port, token: hermes.token });
    lead = askUserAs({
      HOME: home, CLAUDE_MGR_API_URL: `http://127.0.0.1:${port}`, CLAUDE_MGR_API_TOKEN: ids.token, CLAUDE_AGENT_ID: 'lead', CLAUDE_PROJECT_PATH: project, TARS_INSTANCE_ID: ids.instance,
    });

    // a. Hermes down.
    const first = await lead.ask('ASK-ONE which database?');
    keep({ first });
    expect(first.said).toMatch(/^Tars could not confirm that your question \([0-9a-f-]{36}\) reached the user: Hermes did not answer\. Tars keeps trying until /);
    expect(first.ms).toBeLessThan(15_000);
    expect(questions()).toEqual([]);

    // b. Hermes back.
    hermes.mode = 'ok';
    const GONE = 'has now been sent to the user. If they answer, it is typed here.';
    await expect.poll(() => times(GONE), { timeout: 30_000 }).toBe(1);
    expect(questions()).toHaveLength(1);

    // c. The user's reply, then another to the same message.
    hermes.reply({ messageId: questions()[0].messageId }, 'ANSWER-ONE staging');
    await expect.poll(() => times('ANSWER-ONE'), { timeout: 30_000 }).toBe(1);
    hermes.reply({ messageId: questions()[0].messageId }, 'ANSWER-LATE production');
    await expect.poll(() => hermes.sends.some((s) => s.text.includes('it was already answered')), { timeout: 30_000 }).toBe(true);

    // d. A question Hermes takes.
    const second = await lead.ask('ASK-TWO and the port?');
    keep({ second });
    expect(second.said).toMatch(/^Asked the user on Telegram/);
    hermes.reply({ messageId: questions()[1].messageId }, 'ANSWER-TWO 5432');
    await expect.poll(() => times('ANSWER-TWO'), { timeout: 30_000 }).toBe(1);

    // e. What was typed in all, and the log.
    const log = fs.readFileSync(path.join(dir, 'logs', 'relay.log'), 'utf8');
    keep({ typed: typed(), log, sends: hermes.sends.map(({ kind, text }) => ({ kind, text })) });
    expect([times(GONE), times('ANSWER-ONE'), times('ANSWER-LATE'), times('ANSWER-TWO'), times('ASK-ONE')]).toEqual([1, 1, 0, 1, 0]);
    expect(log).toMatch(/question:[0-9a-f-]{36} not sent, try 1: Hermes did not answer\.\n.*question:[0-9a-f-]{36} sent, try \d+\n$/);
    expect(log).not.toMatch(/ASK-ONE|e2e-hermes-token/);
  } finally {
    lead?.kill();
    await app.close().catch(() => {});
    await hermes.close();
    removeHome(home);
  }
});
