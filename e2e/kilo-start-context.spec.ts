import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { execFileSync } from 'child_process';
import { launchSandboxed, recordValues, removeHome } from './fixture.mjs';
import { startStandIn, MODEL_ID } from './stand-in-openai-endpoint.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * What the trace of a Kilo session says of its instructions, in the real app (BAC-1075, services/start-context.ts).
 * Until 3.0.0 it named none, whatever the agent had read, though such a session can be kept for training.
 *
 * Three Kilo agents on one inference endpoint (e2e/stand-in-openai-endpoint.mjs, on loopback), traced, each in a project
 * of its own: one with an AGENTS.md, one with a CLAUDE.md, one with neither. Asserted, for each:
 * 1. The files the trace names with a hash are that project's instruction file alone, by its label and the SHA-256 of
 *    its bytes, and none where there is none; Tars's own rules (~/.tars) are not among them, Kilo reading none of them.
 * 2. The names it looked for and did not find are there, null, never left out.
 * 3. No path of the sandbox is in the start context.
 * With E2E_KILO (the real Kilo's path, 7.9.0; no account, its model is the stand-in) in place of the program that only
 * stays open: 4. each project's word reaches the endpoint in its own agent's request, and in no other's, and nothing of
 * ~/.tars's rules does: what the trace names is what the model was given.
 * The artefact: values.json (each start context, what reached the endpoint), the stand-in's request log, the app's log.
 *
 *   npx playwright test e2e/kilo-start-context.spec.ts     (E2E_KILO=<path of kilo 7.9.0> for the real one)
 */

const EP = 'ep-0e2e75';
const REAL = process.env.E2E_KILO || '';
type Api = { electronAPI: Record<string, Record<string, (...a: unknown[]) => Promise<unknown>>> };
type File = { path: string; sha256: string | null };
type Ctx = { sha256: string; files: File[] };
type Summary = { traceId: string; agentId: string; startedAt: number };
type SessionView = { session: Summary; start?: { startContext?: Ctx } };

const sha = (b: string | Buffer) => createHash('sha256').update(b).digest('hex');
const CASES = [
  { id: 'eeee5555-0000-4000-8000-000000001075', name: 'Ada', project: 'with-agents', file: 'AGENTS.md', word: 'WORD-HERON' },
  { id: 'eeee5555-0000-4000-8000-000000001076', name: 'Bo', project: 'with-claude', file: 'CLAUDE.md', word: 'WORD-OTTER' },
  { id: 'eeee5555-0000-4000-8000-000000001077', name: 'Cy', project: 'with-neither', file: null, word: null },
] as const;
const taskOf = (name: string) => `Task of ${name}: run the probe and report what it printed.`;

test.skip(process.platform === 'win32', 'the stand-in Kilo is a #!node script under /tmp; the start context is held by its unit on every platform');

test('the trace of a kilo session names the instruction file its agent read, and no other', async () => {
  test.setTimeout(5 * 60_000);
  const home = fs.mkdtempSync('/tmp/dorothy-e2e-kilo-context-');
  const dir = path.join(home, '.tars');
  fs.mkdirSync(dir, { recursive: true });
  const folder = (project: string) => path.join(home, 'projects', project);
  for (const c of CASES) {
    fs.mkdirSync(folder(c.project), { recursive: true });
    execFileSync('git', ['init', '-q', folder(c.project)]);
    if (c.file) fs.writeFileSync(path.join(folder(c.project), c.file), `# Rules\n\nThe word of this project is ${c.word}.\n`);
  }
  // A Kilo that only stays open: the trace's start is recorded at the terminal's spawn, before any request.
  let kilo = REAL;
  if (!kilo) {
    kilo = path.join(home, 'bin', 'kilo');
    fs.mkdirSync(path.dirname(kilo), { recursive: true });
    fs.writeFileSync(kilo, `#!${process.execPath}\nif (process.argv.includes('--version')) console.log('7.9.0');\nelse { console.log('kilo stand-in'); setInterval(() => {}, 1000); }\n`, { mode: 0o755 });
  }
  const standinLog = test.info().outputPath('endpoint-requests.jsonl');
  const standin = await startStandIn({ log: standinLog });
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify(CASES.map(c => ({
    id: c.id, name: c.name, character: 'robot', status: 'idle', permissionMode: 'bypass', projectPath: folder(c.project), skills: [],
    createdAt: '2026-12-10T08:00:00.000Z', lastActivity: '2026-12-10T08:00:00.000Z', model: MODEL_ID, endpointId: EP, traces: true,
    provider: 'kilo', cliPath: kilo,
  })), null, 2));
  const projects = CASES.map(c => folder(c.project));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify(projects));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({
    autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', cliPaths: { kilo },
    inferenceEndpoints: [{ id: EP, name: 'Remote host', baseUrl: standin.baseUrl, allowTraces: true, models: [MODEL_ID], approved: true, approvedBaseUrl: standin.baseUrl, holdMaxSeconds: 30 }],
    traces: { record: true, projects, capBytes: 1024 ** 3, retentionDays: 30, pairs: [{ harness: 'kilo', models: '*' }] },
  }, null, 2));

  /** The agent's requests at the endpoint, as text: told apart by its task, which every request of its turn carries. */
  const requestsOf = (name: string) => (fs.existsSync(standinLog) ? fs.readFileSync(standinLog, 'utf8').split('\n') : []).filter(l => l.includes('/chat/completions') && l.includes(taskOf(name)));
  let app: ElectronApplication | undefined;
  try {
    app = await launchSandboxed(electron, home, { env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(31977), DOROTHY_E2E: '1' } });
    const appLog = test.info().outputPath('app.log');
    app.process().stdout?.on('data', (d) => fs.appendFileSync(appLog, d));
    app.process().stderr?.on('data', (d) => fs.appendFileSync(appLog, d));
    const page: Page = await app.firstWindow();
    const api = <T>(group: string, name: string, ...args: unknown[]) =>
      page.evaluate(({ group, name, args }) => ((window as unknown as Api).electronAPI[group][name] as (...a: unknown[]) => Promise<unknown>)(...args), { group, name, args }) as Promise<T>;
    const contextOf = async (id: string) => {
      const { sessions } = await api<{ sessions: Summary[] }>('traces', 'list', {});
      const mine = sessions.find(s => s.agentId === id);
      return mine ? (await api<SessionView>('traces', 'session', mine.traceId)).start?.startContext ?? null : null;
    };

    const values: Record<string, unknown> = { kilo: REAL ? 'real' : 'stand-in' };
    for (const c of CASES) {
      await api('agent', 'start', { id: c.id, prompt: taskOf(c.name) });
      await expect.poll(async () => (await contextOf(c.id))?.files.some(f => f.path.startsWith('tars:')) ?? false, { timeout: 60_000, message: `${c.name}'s start context` }).toBe(true);
      if (REAL) await expect.poll(() => requestsOf(c.name).length, { timeout: 120_000, message: `${c.name}'s request at the endpoint` }).toBeGreaterThan(0);
      const ctx = (await contextOf(c.id))!;
      const sent = requestsOf(c.name).join('\n');
      const got = { words: CASES.flatMap(o => (o.word && sent.includes(o.word) ? [o.word] : [])), tarsRules: /Tars runs this file for every agent it starts/.test(sent), requests: requestsOf(c.name).length };
      values[c.project] = { startContext: ctx, reachedTheEndpoint: REAL ? got : 'not asked: the stand-in sends nothing' };
      recordValues(values);

      const own = ctx.files.filter(f => !f.path.startsWith('tars:'));
      const expected = c.file ? [{ path: `repo:${c.file}`, sha256: sha(fs.readFileSync(path.join(folder(c.project), c.file))) }] : [];
      expect.soft(own.filter(f => f.sha256 !== null), `${c.project}: the files with a hash`).toEqual(expected);
      expect.soft(own.filter(f => f.sha256 === null).map(f => f.path), `${c.project}: AGENTS.md, looked for and absent`)
        .toEqual(expect.arrayContaining(c.file === 'AGENTS.md' ? [] : ['repo:AGENTS.md']));
      expect.soft(ctx.files.map(f => f.path), `${c.project}: Tars's rules`).not.toContain('tars:CLAUDE.md');
      expect.soft(JSON.stringify(ctx).includes(home), `${c.project}: a path of the sandbox`).toBe(false);
      if (REAL) {
        expect.soft(got.words, `${c.project}: the words the model was given`).toEqual(c.word ? [c.word] : []);
        expect.soft(got.tarsRules, `${c.project}: Tars's rules in the request`).toBe(false);
      }
    }
    await page.screenshot({ path: test.info().outputPath('end.png') });
  } finally {
    await app?.close().catch(() => {});
    await standin.close();
    removeHome(home);
  }
});
