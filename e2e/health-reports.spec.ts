import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as http from 'http';
import { spawn } from 'child_process';
import * as zlib from 'zlib';
import type { AddressInfo } from 'net';
import { launchSandboxed, recordValues, removeHome } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * Tars's health, kept on this computer (2.0.3; since 2.1.3 none of it leaves: the privacy page announces no such report),
 * in the real app, against a stand-in of Sentry that records every envelope.
 *
 * With "Send error reports" on: Tars samples its health (every second here, DOROTHY_HEALTH_EVERY_MS); it is killed
 * (SIGKILL, as a crash leaves it) while the Usage page is open; the next launch writes exactly one line of the abrupt end
 * in ~/.tars/logs/tars.log, with its version, uptime and last sample (page /usage), and sends nothing. The window has no
 * way to send a diagnostic. A clean quit, then a launch: no line. With the switch off: the same line, and nothing sent.
 * A second Tars on the same home while the first runs, on a profile of its own (one instance per profile holds on every
 * platform, #429, so two Tars share a home only with two profiles; the Audit's M1 on #418, its probe): no abrupt end is
 * logged, and the record stays the first's, so a kill of the first while the
 * second runs is logged once, at the next launch after both. And a crashed Tars whose pid another process of the user
 * took (the Audit's Low on that fix) is still logged, and the next run keeps its own record.
 * The artefact: values.json with every abrupt end logged and every event the stand-in received (none).
 */

type Event = { tags?: { kind?: string }; exception?: { values?: Array<{ type?: string }> } };
const onWindows = process.platform === 'win32';

/** Sentry's ingest, as the SDK posts to it: envelopes, maybe gzipped. */
async function startFakeSentry() {
  const events: Event[] = [];
  const raw: string[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body = Buffer.concat(chunks);
      if (req.headers['content-encoding'] === 'gzip') body = zlib.gunzipSync(body);
      const text = body.toString('utf8');
      raw.push(text);
      const lines = text.split('\n').filter(Boolean);
      for (let i = 1; i + 1 < lines.length; i += 2) {
        try {
          if (JSON.parse(lines[i]).type === 'event') events.push(JSON.parse(lines[i + 1]));
        } catch { /* not an event item */ }
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return {
    dsn: `http://e2epublickey@127.0.0.1:${port}/1`,
    events, raw,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

function seed(home: string, reportsOn: boolean) {
  const project = path.join(home, 'projects', 'demo');
  const dir = path.join(home, '.tars');
  for (const d of [project, dir]) fs.mkdirSync(d, { recursive: true });
  const agent = (id: string) => ({
    id, name: id, character: 'robot', provider: 'claude', status: 'idle', role: 'worker', permissionMode: 'normal',
    projectPath: project, skills: [], createdAt: '2026-10-15T08:00:00.000Z', lastActivity: '2026-10-15T08:00:00.000Z',
  });
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([agent('a1'), agent('a2')], null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9', errorReportsEnabled: reportsOn }));
  return { samplesFile: path.join(dir, 'health-samples.jsonl') };
}

type Sample = { at: number; page: string | null; slowest: Array<{ channel: string; ms: number }> } & Record<string, unknown>;
/** The abrupt ends in the local log, as it wrote them. */
function abruptEnds(home: string): Array<Record<string, unknown>> {
  const file = path.join(home, '.tars', 'logs', 'tars.log');
  const said = '[health] the last run ended without quitting: ';
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.includes(said)).map((l) => JSON.parse(l.slice(l.indexOf(said) + said.length)));
}
const samplesIn = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as Sample) : []);

async function boot(home: string, dsn: string, port: number, profile?: string): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await launchSandboxed(electron, home, {
    profile,
    env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: String(port), DOROTHY_E2E: '1', DOROTHY_ERROR_REPORTS_DSN: dsn, DOROTHY_HEALTH_EVERY_MS: '1000' },
  });
  const page = await app.firstWindow();
  await page.goto(`${DEV_URL}/usage`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!(window as unknown as { electronAPI?: unknown }).electronAPI);
  return { app, page };
}
const kill = async (app: ElectronApplication) => {
  process.kill(app.process().pid!, 'SIGKILL');
  await new Promise((r) => setTimeout(r, 2_000));
};

test('an abrupt end is logged once at the next launch, and nothing of Tars\'s health leaves, the switch on or off', async () => {
  test.setTimeout(300_000);
  const sentry = await startFakeSentry();
  const values: Record<string, unknown> = {};
  const keep = () => { values.raw = sentry.raw; recordValues(values); };
  const port = Number(apiPort(31434));

  // ── With "Send error reports" on ──
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-health-'));
  const { samplesFile } = seed(home, true);
  try {
    let { app, page } = await boot(home, sentry.dsn, port);
    // Samples with IPC calls in them: the page polls, so some window has a slowest handler.
    await expect.poll(() => samplesIn(samplesFile).filter((s) => s.page === '/usage' && s.slowest.length > 0).length, { timeout: 30_000, message: 'samples taken on /usage, with their slowest handlers' }).toBeGreaterThanOrEqual(2);
    await kill(app);
    // What that run left on disk, before the next run samples.
    const leftByThatRun = samplesIn(samplesFile);

    ({ app, page } = await boot(home, sentry.dsn, port));
    await expect.poll(() => abruptEnds(home).length, { timeout: 30_000, message: 'the abrupt end, in the local log' }).toBe(1);
    const [logged] = abruptEnds(home);
    values.abruptEnd = logged;
    const version = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8')).version as string;
    expect(logged.previousVersion).toBe(version);
    expect(typeof logged.uptimeMinutes).toBe('number');
    // The last sample of that run, whole, its slowest handlers included, as it is on disk.
    expect(logged.lastSample).toEqual(leftByThatRun.at(-1));
    expect(logged.lastSample).toMatchObject({ page: '/usage', agents: 2, running: 0 });
    expect(Object.keys(logged).sort()).toEqual(['crashType', 'lastSample', 'previousVersion', 'uptimeMinutes']);
    // Nothing of it leaves, and the window has no way to send any.
    await page.waitForTimeout(5_000);
    expect(sentry.raw).toEqual([]);
    expect(await page.evaluate(() => 'diagnostic' in (window as unknown as { electronAPI: object }).electronAPI)).toBe(false);
    keep();

    // ── A clean quit, then a launch: nothing ──
    await app.close();
    ({ app, page } = await boot(home, sentry.dsn, port));
    await page.waitForTimeout(5_000);
    expect(abruptEnds(home).length).toBe(1);
    expect(sentry.raw).toEqual([]);
    await app.close();
    expect(fs.statSync(samplesFile).size).toBeLessThanOrEqual(256 * 1024);
    keep();
  } finally {
    await removeHome(home);
  }

  // ── With the switch off: the same line, and nothing leaves ──
  const off = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-health-off-'));
  const offSeed = seed(off, false);
  try {
    let { app, page } = await boot(off, sentry.dsn, port);
    await expect.poll(() => samplesIn(offSeed.samplesFile).length, { timeout: 30_000, message: 'samples are kept with the switch off too' }).toBeGreaterThanOrEqual(1);
    await kill(app);
    ({ app, page } = await boot(off, sentry.dsn, port));
    await expect.poll(() => abruptEnds(off).length, { timeout: 30_000, message: 'the abrupt end, logged with the switch off too' }).toBe(1);
    await page.waitForTimeout(5_000);
    expect(sentry.raw).toEqual([]);
    await app.close();
    keep();
  } finally {
    await removeHome(off);
    await sentry.close();
  }
});

test('a second Tars on the same home logs no abrupt end while the first runs, and the record stays the first\'s', async () => {
  test.setTimeout(240_000);
  const sentry = await startFakeSentry();
  const values: Record<string, unknown> = {};
  const port = Number(apiPort(31432)); // and 31433 for the second Tars
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-health2-'));
  const { samplesFile } = seed(home, true);
  let first: ElectronApplication | undefined;
  let second: ElectronApplication | undefined;
  try {
    ({ app: first } = await boot(home, sentry.dsn, port));
    await expect.poll(() => samplesIn(samplesFile).length, { timeout: 30_000, message: 'the first Tars samples' }).toBeGreaterThanOrEqual(1);
    // A profile of its own: on one profile the second hands over to the first and ends (one-tars-per-profile.spec.ts).
    // Two profiles on one home share ~/.tars-private, the run record among it: the case this test is about.
    ({ app: second } = await boot(home, sentry.dsn, port + 1, 'electron-profile-2'));
    await new Promise((r) => setTimeout(r, 10_000));
    values.firstStillAlive = first.process().exitCode === null;
    values.secondAlive = second.process().exitCode === null;
    values.abruptEndsWhileBothRun = abruptEnds(home);
    recordValues(values);
    expect(values.firstStillAlive, 'the first Tars still runs').toBe(true);
    expect(abruptEnds(home), 'no abrupt end logged while the first Tars runs').toEqual([]);

    // The first ends abruptly while the second runs; the second quits; the next launch logs the first's end, once.
    await kill(first);
    first = undefined;
    await second.close();
    second = undefined;
    ({ app: first } = await boot(home, sentry.dsn, port));
    await expect.poll(() => abruptEnds(home).length, { timeout: 30_000, message: "the first's abrupt end, logged at the next launch" }).toBe(1);
    [values.abruptEndAfter] = abruptEnds(home);
    expect(sentry.raw).toEqual([]);
    recordValues(values);
  } finally {
    await second?.close().catch(() => {});
    await first?.close().catch(() => {});
    await sentry.close();
    await removeHome(home);
  }
});

test('a crashed Tars whose pid another process took is logged, and the next run keeps its own record', async () => {
  test.setTimeout(180_000);
  test.skip(onWindows, 'the single-instance lock: a live pid in the record is never another Tars there');
  const sentry = await startFakeSentry();
  const values: Record<string, unknown> = {};
  const port = Number(apiPort(31432));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-health3-'));
  const { samplesFile } = seed(home, true);
  const record = path.join(home, '.tars-private', 'run-state.json');
  let taker: ReturnType<typeof spawn> | undefined;
  let app: ElectronApplication | undefined;
  try {
    ({ app } = await boot(home, sentry.dsn, port));
    await expect.poll(() => samplesIn(samplesFile).length, { timeout: 30_000 }).toBeGreaterThanOrEqual(1);
    await kill(app);
    // A process of this user, alive as the next Tars starts: the one that took the crashed Tars's pid. Started after
    // the crash, as such a process is (macOS reads a start to the second: one started with Tars would read as Tars).
    taker = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore' });
    const crashed = JSON.parse(fs.readFileSync(record, 'utf8')) as { pid: number; processStart?: string };
    values.crashedRecord = { pid: crashed.pid, processStart: crashed.processStart };
    expect(crashed.processStart, 'the record keeps when its process started').toEqual(expect.any(String));
    fs.writeFileSync(record, JSON.stringify({ ...crashed, pid: taker.pid }));
    values.taker = { pid: taker.pid };

    ({ app } = await boot(home, sentry.dsn, port));
    await expect.poll(() => abruptEnds(home).length, { timeout: 30_000, message: 'the crash logged, the live pid not taken for a Tars' }).toBe(1);
    const now = JSON.parse(fs.readFileSync(record, 'utf8')) as { pid: number };
    values.recordAfter = now;
    expect(now.pid, 'the record is this run\'s').toBe(app.process().pid);
    recordValues({ ...values, abruptEnds: abruptEnds(home), raw: sentry.raw });
  } finally {
    taker?.kill();
    await app?.close().catch(() => {});
    await sentry.close();
    await removeHome(home);
  }
});

