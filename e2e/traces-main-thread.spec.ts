import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';
import { execFileSync, fork, type ChildProcess } from 'child_process';
import { launchSandboxed, recordValues, removeHome, stepShot } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * The window answers while agents on an endpoint work, whatever the size of the trace store (P0 of 20/12). In 2.1.0
 * each of their requests summed the whole store on the main process's only thread, where every click waits too: 10 s
 * and more at 2 GB. The real app on a sandbox HOME whose store is seeded as 2.1.0 leaves one
 * (__tests__/fixtures/traces-main-thread/seed.cjs), and an agent's harness, in a process of its own, that sends its
 * requests through the app's endpoint proxy while the window asks for the lists a click asks for.
 *
 *   npx playwright test e2e/traces-main-thread.spec.ts                         64 MiB
 *   TRACES_STORE_GIB=2 npx playwright test e2e/traces-main-thread.spec.ts      the owner's size
 *
 * How it fails, written before its first run:
 * 1. The main thread is held more than 100 ms while the requests come, read by a timer in the main process itself.
 * 2. The main process runs a statement of its own on the store (counted on better-sqlite3's own prototype there).
 * 3. The thread is free because nothing was recorded: the session does not hold every request sent, or the window's
 *    list does not show it.
 * 4. The store's thread does not start in Electron, or keeps the app from quitting.
 * 5. An uncaught error in the page.
 * The artefact: values.json (the longest hold, each answer's time, the statements), the Traces page.
 */

const Q = 'eeee5555-0000-4000-8000-0000000000f1';
const EP = 'ep-0e2ef1';
const GIB = Number(process.env.TRACES_STORE_GIB) || 0.0625;
const FIXTURES = path.resolve('__tests__', 'fixtures', 'traces-main-thread');
const dist = path.resolve('electron', 'dist');
const runtime = `${dist}/services/traces-runtime.js`;
type Api = { electronAPI: Record<string, Record<string, (...a: unknown[]) => Promise<unknown>>> };

test('the window answers while an agent on an endpoint works, on a store of the size the owner has', async () => {
  test.setTimeout(15 * 60_000);
  const home = fs.mkdtempSync('/tmp/dorothy-e2e-traces-thread-');
  const project = path.join(home, 'projects', 'project-a');
  const dir = path.join(home, '.tars');
  for (const d of [project, path.join(dir, 'traces')]) fs.mkdirSync(d, { recursive: true });
  const seeded = JSON.parse(execFileSync(process.execPath, [path.join(FIXTURES, 'seed.cjs'), dist, path.join(dir, 'traces', 'traces.db'), String(GIB)], { encoding: 'utf8' })) as { bytes: number; sessions: number };
  const peer: ChildProcess = fork(path.join(FIXTURES, 'peer.cjs'), [], { stdio: 'inherit' });
  const told = <T>(did: string) => new Promise<T>((resolve, reject) => {
    const on = (m: { did: string; error?: string }) => { if (m.did !== did) return; peer.off('message', on); if (m.error) reject(new Error(m.error)); else resolve(m as T); };
    peer.on('message', on);
  });
  const { endpoint } = await told<{ endpoint: number }>('listen');
  const base = `http://127.0.0.1:${endpoint}/v1`;
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([{
    id: Q, name: 'Q', status: 'idle', provider: 'qwen-code', model: 'open-model-1', endpointId: EP, projectPath: project, skills: [], character: 'robot',
    createdAt: new Date().toISOString(), lastActivity: new Date().toISOString(),
  }], null, 2));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({
    autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9',
    inferenceEndpoints: [{ id: EP, name: 'E', baseUrl: base, approved: true, approvedBaseUrl: base, models: ['open-model-1'], holdMaxSeconds: 5 }],
    traces: { record: true, projects: [], capBytes: 5 * 1024 ** 3, retentionDays: 30, pairs: [] },
  }, null, 2));

  const values: Record<string, unknown> = { gib: GIB, seeded };
  const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };
  const errors: string[] = [];
  let app: ElectronApplication | undefined;
  try {
    app = await launchSandboxed(electron, home, { env: { NODE_ENV: 'development', DOROTHY_DEV_URL: `${DEV_URL}/traces`, DOROTHY_API_PORT: apiPort(31981), DOROTHY_E2E: '1' } });
    const page = await app.firstWindow();
    page.on('pageerror', e => errors.push(String(e)));
    await page.setViewportSize({ width: 1440, height: 900 });
    const api = <T>(group: string, name: string, ...args: unknown[]) =>
      page.evaluate(({ group, name, args }) => ((window as unknown as Api).electronAPI[group][name])(...args), { group, name, args }) as Promise<T>;
    await expect.poll(() => api<{ sessions: number }>('traces', 'stats').then(s => s.sessions), { timeout: 120_000 }).toBe(seeded.sessions);

    // The watch, in the main process: how late a 2 ms timer runs, and the statements run there on the store.
    const opened = await app.evaluate((_e, { runtime, dist, agentId }) => {
      const req = process.mainModule!.require;
      const w = { worst: 0, over: 0, sql: [] as string[], last: performance.now() };
      (globalThis as Record<string, unknown>).__watch = w;
      const proto = req(`${dist}/../../node_modules/better-sqlite3`).prototype;
      for (const name of ['prepare', 'exec']) {
        const own = proto[name];
        proto[name] = function (this: { name: string }, sql: string, ...rest: unknown[]) { if (this.name.endsWith('traces.db')) w.sql.push(String(sql).slice(0, 80)); return own.call(this, sql, ...rest); };
      }
      const rt = req(runtime);
      const { token } = rt.openEndpointSession(agentId);
      const tick = () => { const now = performance.now(); const held = now - w.last - 2; if (held > w.worst) w.worst = held; if (held > 100) w.over++; w.last = performance.now(); setTimeout(tick, 2); };
      setTimeout(() => { w.last = performance.now(); tick(); }, 1500);
      return { token: token as string, traceId: rt.liveTraceOf(agentId) as string, proxy: rt.PROXY_BASE as string };
    }, { runtime, dist, agentId: Q });
    expect(opened.token, 'an endpoint session for Q').toBeTruthy();
    await page.waitForTimeout(2000);

    // 30 requests, five a second, each resending a history of 450 KB; meanwhile what a click asks for, over and over.
    const sent = 30;
    const worked = told('requests');
    peer.send({ do: 'requests', proxy: opened.proxy, token: opened.token, count: sent, everyMs: 200 });
    const answers: number[] = [];
    let going = true;
    void worked.then(() => { going = false; }, () => { going = false; });
    while (going) {
      const t = Date.now();
      await api('traces', 'settings');
      answers.push(Date.now() - t);
      await api('traces', 'list', {});
      await page.waitForTimeout(50);
    }
    await worked;
    const watch = await app.evaluate(() => (globalThis as unknown as { __watch: { worst: number; over: number; sql: string[] } }).__watch);
    const held = { worstMs: Math.round(watch.worst * 10) / 10, over100: watch.over };
    keep({ held, sql: watch.sql, answers: { count: answers.length, worstMs: Math.max(...answers) } });

    await expect.poll(() => api<{ session: { requestCount: number } }>('traces', 'session', opened.traceId).then(s => s.session.requestCount), { timeout: 30_000, message: 'every request recorded' }).toBe(sent);
    const listed = await api<{ sessions: Array<{ traceId: string }> }>('traces', 'list', {});
    keep({ listed: listed.sessions.length, shown: listed.sessions[0]?.traceId === opened.traceId });
    expect(listed.sessions[0]?.traceId, "the window's list opens on it").toBe(opened.traceId);
    await stepShot(page, '01-traces');

    expect(watch.sql, 'statements the main process ran on the store').toEqual([]);
    expect(held.worstMs, `the main thread held ${held.worstMs} ms`).toBeLessThanOrEqual(100);

    const quitting = Date.now();
    await app.close();
    app = undefined;
    keep({ quitMs: Date.now() - quitting, errors });
    expect(Date.now() - quitting, 'the quit').toBeLessThan(15_000);
    expect(errors, errors.join('\n')).toEqual([]);
  } finally {
    await app?.close().catch(() => { /* gone */ });
    if (peer.connected) peer.disconnect();
    await removeHome(home);
  }
});
