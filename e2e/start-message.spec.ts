import { test, expect, _electron as electron } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchSandboxed, recordValues, removeHome, stepShot } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';
import { writeFakeClis } from './fake-clis.mjs';

/**
 * A message sent to an agent whose CLI is starting arrives once, in order, or its sender is told it did not go in
 * (3.0.0, #862 carried on), whichever CLI the agent runs. Through the app's own window, local API and terminals.
 *
 * How it fails, written before the code:
 * 1. It is typed the moment the CLI's process runs, before its screen reads keys, and lost while its sender is answered
 *    200: opencode, pi, grok, amp; Qwen Code and Gemini, whose SessionStart hook comes before their field.
 * 2. Of two messages sent meanwhile, one is lost, one goes in twice, or the second goes in first.
 * 3. A CLI that takes seconds to draw anything is typed into on a clock counted from its process.
 * 4. A CLI that never draws: the sender is answered 200, or gets no answer inside the 30 s its MCP tool waits.
 * 5. An agent stopped while a message waits for it is started again by that message.
 * 6. amp takes its launch task typed in: a message sent meanwhile goes in before it.
 *
 * The CLIs are the stand-ins of e2e/fake-clis.mjs and e2e/fake-codex.mjs with `readiness` on: each drops what is typed
 * before it reads, and logs it (READY there says what was measured, and what is assumed for the CLIs not installed
 * here). On the build before, red in every cell but claude's and codex's.
 * The artefact: values.json (each answer, and what each CLI logged), a screenshot.
 */

type Rec = Record<string, unknown> & { agent?: string | null; turn?: boolean; text?: string; head?: string; launch?: boolean; dropped?: string; afterMs?: number };
type Answer = { status: number; body: { starting?: boolean; stopped?: boolean } | null; ms: number };
type Api = { electronAPI: { agent: {
  start(p: { id: string; prompt: string }): Promise<unknown>;
  stop(id: string, reason?: string): Promise<unknown>;
  get(id: string): Promise<{ id: string; status: string } | null>;
} } };

const EVERY_CLI = ['claude', 'codex', 'qwen-code', 'gemini', 'opencode', 'pi', 'amp', 'grok'];
const SLOW_MS = 7_000;

test.skip(process.platform === 'win32', 'the stand-ins run the hooks with /bin/sh, as cli-matrix.spec.ts');

test('a message sent while a CLI starts arrives once and in order, or its sender is told', async () => {
  test.setTimeout(6 * 60_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-start-message-'));
  const project = path.join(home, 'projects', 'demo');
  const dir = path.join(home, '.tars');
  for (const d of [project, dir, path.join(home, '.codex')]) fs.mkdirSync(d, { recursive: true });
  const fakes = writeFakeClis(home, undefined, { readiness: true }) as Record<string, string>;
  /** opencode's stand-in, drawing at `ms`: a slow start, or a CLI that never comes up. */
  const drawingAt = (name: string, ms: number) => {
    const file = path.join(home, name, 'opencode');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, fs.readFileSync(fakes.opencode, 'utf8').replace('\n', `\nprocess.env.FAKE_DRAWS_AT_MS = '${ms}';\n`), { mode: 0o755 });
    return file;
  };
  const worker = (id: string, provider: string, cliPath: string) => ({ id, name: id, provider, role: 'worker', cliPath });
  const agents = [
    { id: 's-lead', name: 'Project Lead', provider: 'claude', role: 'orchestrator', cliPath: fakes.claude },
    ...EVERY_CLI.map((cli) => worker(`s-${cli}`, cli, fakes[cli])),
    worker('s-slow', 'opencode', drawingAt('slow', SLOW_MS)),
    worker('s-never', 'opencode', drawingAt('never', 900_000)),
    worker('s-stopped', 'opencode', drawingAt('stopped', 900_000)),
    worker('s-task', 'amp', fakes.amp),
  ];
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify(agents.map((a) => ({
    character: 'robot', status: 'idle', projectPath: project, skills: [], permissionMode: 'bypass',
    createdAt: '2026-12-23T08:00:00.000Z', lastActivity: '2026-12-23T08:00:00.000Z', ...a,
  })), null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({
    autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9',
    cliPaths: { claude: fakes.claude, codex: fakes.codex, gemini: fakes.gemini, opencode: fakes.opencode, pi: fakes.pi, amp: fakes.amp, grok: fakes.grok, qwencode: fakes['qwen-code'], additionalPaths: [path.join(home, 'bin')] },
    codexEnabled: true, geminiEnabled: true, opencodeEnabled: true, piEnabled: true, ampEnabled: true, grokEnabled: true,
  }));
  const port = apiPort(31742);
  const dist = path.resolve('electron', 'dist');
  const lines = (file: string): Rec[] => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) as Rec; } catch { return {}; } }) : []);
  /** What one agent's CLI logged. codex's stand-in has a file of its own, and one agent here. */
  const recs = (id: string) => (id === 's-codex' ? lines(path.join(home, 'fake-codex.jsonl')) : lines(path.join(home, 'fake-cli.jsonl')).filter((r) => r.agent === id));
  /** The marks among `marks`, in the order its turns took them: a message's words are at a long turn's head or its end. */
  const taken = (id: string, marks: string[]) => recs(id).filter((r) => r.turn)
    .flatMap((r) => marks.filter((m) => `${r.head ?? ''}\n${r.text ?? ''}`.includes(m)));
  const seen: Record<string, unknown> = {};

  const app = await launchSandboxed(electron, home, {
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: port, DOROTHY_E2E: '1' },
  });
  try {
    const page = await app.firstWindow();
    await page.goto(`${DEV_URL}/agents`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window as unknown as Partial<Api>).electronAPI);
    // The project's orchestrator sends, as its send_message does: with a token of its own.
    const token = await app.evaluate((_e, { dist }) => process.mainModule!.require(`${dist}/core/agent-tokens.js`).mintRunToken('s-lead').token as string, { dist });
    const start = (id: string, prompt = '') => page.evaluate((p) => (window as unknown as Api).electronAPI.agent.start(p), { id, prompt });
    const once = async (id: string, message: string): Promise<Answer> => {
      const at = Date.now();
      const r = await fetch(`http://127.0.0.1:${port}/api/agents/${id}/message`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'X-Tars-Caller-Id': 's-lead' }, body: JSON.stringify({ message }),
      });
      return { status: r.status, body: await r.json().catch(() => null), ms: Date.now() - at };
    };
    /** Sent again when told it is still starting, as that answer asks: on a loaded machine a start takes longer. */
    const send = async (id: string, message: string): Promise<Answer[]> => {
      const answers = [await once(id, message)];
      while (answers.length < 4 && answers[answers.length - 1].body?.starting) answers.push(await once(id, message));
      return answers;
    };

    // ── A message to each CLI as it starts (1), a slow one too (3), and one more once it is answered (2) ──
    const pairs = [...EVERY_CLI.map((cli) => `s-${cli}`), 's-slow'];
    const sent = Object.fromEntries(await Promise.all(pairs.map(async (id) => {
      await start(id);
      const first = await send(id, 'MARK-ONE>> ECHO one');
      return [id, { first, second: await send(id, 'MARK-TWO>> ECHO two') }] as const;
    })));
    const together = async (id: string) => {
      const [first, second] = [once(id, 'MARK-THREE>> ECHO three'), new Promise((r) => setTimeout(r, 300)).then(() => once(id, 'MARK-FOUR>> ECHO four'))];
      return Promise.all([first, second]);
    };
    seen.sent = sent;
    const MARKS = ['MARK-ONE>>', 'MARK-TWO>>'];
    await expect.poll(() => pairs.filter((id) => taken(id, MARKS).length < 2), { timeout: 60_000 }).toEqual([]).catch(() => { /* each said below */ });
    await new Promise((r) => setTimeout(r, 3_000)); // a second copy, if one was held, goes in by now
    for (const id of pairs) {
      seen[id] = { taken: taken(id, MARKS), dropped: recs(id).filter((r) => r.dropped !== undefined).map((r) => ({ at: r.afterMs, keys: String(r.dropped).slice(0, 60) })) };
      expect.soft(taken(id, MARKS), `${id}: ${JSON.stringify(seen[id])}`).toEqual(MARKS);
    }

    // ── Two held at the same time by one start, in order (2) ──
    await page.evaluate((id) => (window as unknown as Api).electronAPI.agent.stop(id, 'e2e: started again'), 's-slow');
    await start('s-slow');
    seen.together = await together('s-slow');
    const LATER = ['MARK-THREE>>', 'MARK-FOUR>>'];
    await expect.poll(() => taken('s-slow', LATER).length, { timeout: 30_000 }).toBeGreaterThanOrEqual(2).catch(() => { /* said below */ });
    expect.soft(taken('s-slow', LATER), JSON.stringify(seen.together)).toEqual(LATER);

    // ── amp's launch task before a message sent meanwhile (6) ──
    await start('s-task', 'MARK-TASK>> ECHO task');
    seen.task = await send('s-task', 'MARK-AFTER>> ECHO after');
    const ORDER = ['MARK-TASK>>', 'MARK-AFTER>>'];
    await expect.poll(() => taken('s-task', ORDER).length, { timeout: 30_000 }).toBeGreaterThanOrEqual(2).catch(() => { /* said below */ });
    expect.soft(taken('s-task', ORDER), JSON.stringify(seen.task)).toEqual(ORDER);

    // ── A CLI that never draws: said to the sender, in time, and typed nowhere (4) ──
    await start('s-never');
    const never = await once('s-never', 'MARK-NEVER>> ECHO never');
    seen.never = never;
    expect.soft(never.status, JSON.stringify(never)).toBe(409);
    expect.soft(never.body?.starting).toBe(true);
    expect.soft(never.ms).toBeLessThan(30_000);
    expect.soft(recs('s-never').filter((r) => String(r.dropped ?? '').includes('MARK-NEVER')), 'typed into a CLI that reads nothing').toEqual([]);

    // ── An agent stopped while a message waits for it stays stopped (5) ──
    await start('s-stopped');
    const waited = once('s-stopped', 'MARK-STOPPED>> ECHO stopped');
    await expect.poll(() => recs('s-stopped').filter((r) => r.launch).length, { timeout: 20_000 }).toBe(1);
    await page.evaluate((id) => (window as unknown as Api).electronAPI.agent.stop(id, 'e2e: stopped while it starts'), 's-stopped');
    const stopped = await waited;
    await new Promise((r) => setTimeout(r, 3_000)); // a session started by the message would have launched by now
    const after = await page.evaluate((id) => (window as unknown as Api).electronAPI.agent.get(id), 's-stopped');
    seen.stopped = { answer: stopped, status: after?.status, launches: recs('s-stopped').filter((r) => r.launch).length };
    expect.soft(stopped.status, JSON.stringify(stopped)).toBe(409);
    expect.soft(stopped.body?.stopped).toBe(true);
    expect.soft(after?.status).toBe('stopped');
    expect.soft(recs('s-stopped').filter((r) => r.launch).length, 'started again by the message').toBe(1);

    await stepShot(page, 'start-message-agents');
  } finally {
    recordValues(seen);
    await app.close().catch(() => { /* gone */ });
    await removeHome(home).catch(() => { /* kept for a look */ });
  }
});
