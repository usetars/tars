import { test, expect, _electron as electron } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { launchSandboxed, recordValues, removeHome, sandboxPath } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

/**
 * BAC-1057, in the real app: a launch that dies in a heavy startup step is
 * recorded with that step, the next launch skips it, and after three short
 * crashes in a row Tars starts in safe mode, skips every heavy startup step,
 * says which ones it skipped in run-state.json, and stays open. A launch that
 * stays open for the hold leaves safe mode by itself.
 *
 * The three crashes happen in three different startup steps: run-token-sweep,
 * traces-sweep and claude-stats. The final launch has no kill step, so it
 * reaches safe mode and opens its window. The sandbox has a real trace store,
 * whose sessions wait for the check of their branch: without one there is
 * nothing to sweep, and no step.
 *
 * Added after the Audit's B2 and M4 on #1020, before their fix. How they fail:
 * 1. Tars dies while the traces sweep still runs, after the kanban migration,
 *    which starts after it, has ended: the record no longer names the sweep, and
 *    the next launch starts it again, on the session that killed the last one.
 * 2. A launch that skips the kanban migration shows an agent's id on the board
 *    in place of its name.
 * 3. (HQ's condition, 22/12.) The user is not told what is off nor until when,
 *    or the launch that skipped the sweep does not stay open.
 */

const ADA = 'eeee5555-0000-4000-8000-0000000000a7';

type RunState = {
  cleanExit?: boolean;
  safeMode?: boolean;
  shortCrashes?: number;
  steps?: string[];
  skippedSteps?: string[];
};

const readRunState = (home: string): RunState => {
  try {
    return JSON.parse(fs.readFileSync(path.join(home, '.tars-private', 'run-state.json'), 'utf8')) as RunState;
  } catch {
    return {};
  }
};

const envFor = (home: string, extra: Record<string, string> = {}) => ({
  NODE_ENV: 'development',
  DOROTHY_DEV_URL: DEV_URL,
  DOROTHY_API_PORT: apiPort(31500),
  DOROTHY_E2E: '1',
  ...extra,
});

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=owner', '-c', 'user.email=owner@example.com', '-c', 'commit.gpgSign=false', ...args], { cwd, encoding: 'utf8' }).trim();

/** A project on a branch still open, and a store with `sessions` ended sessions of it, each due the check of that branch. */
function seedTraces(home: string, project: string, sessions: number): void {
  git(project, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(project, 'readme.md'), 'base\n');
  git(project, 'add', '-A');
  git(project, 'commit', '-q', '-m', 'c0');
  git(project, 'checkout', '-q', '-b', 'feat/x');
  git(project, 'commit', '-q', '--allow-empty', '-m', 'c1');
  fs.mkdirSync(path.join(home, '.tars', 'traces'), { recursive: true });
  const due = execFileSync(process.execPath, [path.resolve('__tests__', 'fixtures', 'start-safe', 'seed.cjs'), path.resolve('electron', 'dist'),
    path.join(home, '.tars', 'traces', 'traces.db'), project, 'feat/x', git(project, 'rev-parse', 'HEAD'), String(sessions)], { encoding: 'utf8' });
  expect(Number(due), 'sessions due a check').toBe(sessions);
}

/** A launch, and all the main process prints from its first moment: listened to before the fixture's own questions to the app, which its start does not wait for. */
async function launchListened(home: string, env: Record<string, string>): Promise<{ app: Awaited<ReturnType<typeof launchSandboxed>>; said: () => string }> {
  let out = '';
  const listened = {
    launch: async (options: Parameters<typeof electron.launch>[0]) => {
      const app = await electron.launch(options);
      app.process().stdout?.on('data', (chunk) => { out += String(chunk); });
      return app;
    },
  };
  return { app: await launchSandboxed(listened as typeof electron, home, { env }), said: () => out };
}

async function launchUntilKilled(home: string, step: string): Promise<void> {
  let app: Awaited<ReturnType<typeof launchSandboxed>> | null = null;
  try {
    app = await launchSandboxed(electron, home, {
      env: envFor(home, { DOROTHY_E2E_KILL_STEP: step }),
    });
  } catch {
    // The process may die before Playwright finishes attaching to it.
  }
  if (app) {
    const proc = app.process();
    if (proc.exitCode === null && proc.signalCode === null) {
      await Promise.race([
        new Promise<void>((resolve) => proc.once('exit', () => resolve())),
        new Promise<void>((resolve) => { setTimeout(resolve, 20_000).unref?.(); }),
      ]);
    }
    try { await app.close(); } catch { /* already gone */ }
  }
  await expect.poll(() => readRunState(home).steps ?? [], { timeout: 30_000 }).toContain(step);
}

test('three short startup crashes put Tars in safe mode, it skips the heavy steps and stays open', async () => {
  test.setTimeout(240_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-safe-start-'));
  const project = path.join(home, 'projects', 'demo');
  const dir = path.join(home, '.tars');
  for (const d of [project, dir]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false }));
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([{
    id: ADA, name: 'Ada', status: 'idle', provider: 'claude', projectPath: project, skills: [], character: 'robot',
    createdAt: '2026-12-22T08:00:00.000Z', lastActivity: '2026-12-22T08:00:00.000Z',
  }]));
  seedTraces(home, project, 2);

  // Three launches in a row, each killed inside a different heavy startup step.
  await launchUntilKilled(home, 'run-token-sweep');
  await launchUntilKilled(home, 'traces-sweep');
  await launchUntilKilled(home, 'claude-stats');
  const beforeSafeMode = readRunState(home);
  expect(beforeSafeMode).toMatchObject({ shortCrashes: 2, safeMode: false });
  expect(beforeSafeMode.steps).toContain('claude-stats');

  // The fourth launch has no kill step: it reaches safe mode, skips the heavy
  // startup steps, opens its window and stays open.
  const { app, said } = await launchListened(home, envFor(home, { DOROTHY_E2E_START_HOLD_MS: '20000' }));
  let during: RunState = {};
  let afterHold: RunState = {};
  try {
    // Read before the page: its first compilation may take longer than the hold, which ends safe mode.
    await expect.poll(() => readRunState(home).safeMode, { timeout: 30_000 }).toBe(true);
    await expect.poll(() => readRunState(home).skippedSteps, { timeout: 30_000 })
      .toEqual(['run-token-sweep', 'traces-sweep', 'kanban-migrate', 'claude-stats']);
    during = readRunState(home);
    const page = await app.firstWindow();
    await page.goto(`${DEV_URL}/`, { waitUntil: 'domcontentloaded' });
    await expect.poll(said, { timeout: 60_000 }).toContain('[startup] Tars: safe mode. Tars stopped 3 times in a row just after starting. Off until you quit Tars and open it again: removing leftover task files, cleaning up old traces, moving old kanban tasks to Hermes, counting Claude usage in advance. Recording is not affected.');
    await expect.poll(said, { message: 'sent as a notification' }).toContain('[notification] title="Tars: safe mode"');
    expect(during).toMatchObject({ safeMode: true, shortCrashes: 3 });
    expect(during.steps ?? []).toEqual([]);
    // The board still says who holds a task: its agents' names are not part of the migration that is skipped.
    const holder = await app.evaluate(async (_e, { module, project, id }) => {
      const board = { board: async () => ({ success: true, board: { columns: [{ tasks: [{ id: 't_1', title: 'one', status: 'ready', assignee: `tars:${id}`, tenant: project }] }] } }) };
      const listed = await process.mainModule!.require(module).listTasks(board, { agentId: id, name: 'Ada', projectPath: project }, {});
      return listed.ok ? listed.value.map((t: { holder: string | null }) => t.holder) : listed;
    }, { module: path.resolve('electron', 'dist', 'services', 'kanban-board.js'), project, id: ADA });
    recordValues({ holderInSafeMode: holder });
    expect(holder, 'the board in safe mode').toEqual([`Ada (${ADA.slice(0, 8)})`]);
    expect(app.process().exitCode, 'Tars stays open in safe mode').toBeNull();

    // A launch that holds leaves safe mode by itself, without a restart.
    await expect.poll(() => readRunState(home).safeMode, { timeout: 40_000 }).toBe(false);
    afterHold = readRunState(home);
    expect(afterHold).toMatchObject({ safeMode: false, shortCrashes: 0 });
    expect(afterHold.skippedSteps).toEqual(during.skippedSteps);
    expect(app.process().exitCode, 'Tars stays open after leaving safe mode').toBeNull();
    recordValues({ beforeSafeMode, duringSafeMode: during, afterHold, title: await page.title() });
  } finally {
    await app.close();
  }
  const ended = readRunState(home);
  recordValues({ afterQuit: ended });
  expect(ended.cleanExit).toBe(true);
  expect(ended.skippedSteps).toEqual(['run-token-sweep', 'traces-sweep', 'kanban-migrate', 'claude-stats']);
});

test('Tars killed while the traces sweep runs, after the kanban migration ended, skips that sweep at the next launch', async () => {
  test.skip(process.platform === 'win32', 'the slow git is a shell script; the record itself is proven on every system by run-state.test.ts 23');
  test.setTimeout(300_000);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-sweep-killed-'));
  const project = path.join(home, 'projects', 'demo');
  for (const d of [project, path.join(home, '.tars')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(home, '.tars', 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(home, '.tars', 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false }));
  seedTraces(home, project, 10);

  // git as the app finds it: the one question a branch's check asks of the history takes 8 s, under its 10 s limit,
  // and is counted. Everything else is git's own.
  const checks = path.join(home, 'branch-checks.log');
  const slow = path.join(home, 'slow-git');
  fs.mkdirSync(slow);
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(slow, 'git'), `#!/bin/sh\ncase " $* " in *" merge-base "*) echo check >> '${checks}'; sleep 8;; esac\nexec '${real}' "$@"\n`, { mode: 0o755 });
  const checked = () => (fs.existsSync(checks) ? fs.readFileSync(checks, 'utf8').split('\n').filter(Boolean).length : 0);
  const launch = (extra: Record<string, string> = {}) => launchListened(home, envFor(home, { ...extra, PATH: `${slow}${path.delimiter}${sandboxPath(home)}` }));

  const values: Record<string, unknown> = {};
  const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };
  let app: Awaited<ReturnType<typeof launchSandboxed>> | null = null;
  try {
    // The sweep is in its first branch check: the migration, started right after it in the same tick, has ended.
    ({ app } = await launch());
    await app.firstWindow();
    await expect.poll(checked, { timeout: 90_000, message: 'the sweep checks a branch' }).toBeGreaterThan(0);
    await expect.poll(() => readRunState(home).steps ?? [], { timeout: 60_000 }).not.toContain('kanban-migrate');
    const killed = readRunState(home);
    keep({ whenKilled: killed, checksWhenKilled: checked() });
    const first = app.process();
    const gone = new Promise<void>((resolve) => { first.once('exit', () => resolve()); });
    first.kill('SIGKILL');
    await gone;
    await app.close().catch(() => { /* already gone */ });
    app = null;
    expect.soft(killed.steps ?? [], 'the sweep under way is on the record').toContain('traces-sweep');

    // The next launch: it skips the sweep, tells the user, checks no branch, and stays open.
    const before = checked();
    const skipping = await launch({ DOROTHY_E2E_START_HOLD_MS: '20000' });
    app = skipping.app;
    const said = skipping.said;
    const page = await app.firstWindow();
    await page.goto(`${DEV_URL}/`, { waitUntil: 'domcontentloaded' });
    const told = '[startup] Tars: startup step skipped. Tars stopped while it cleaned up old traces. That is off until you quit Tars and open it again. Recording is not affected.';
    await expect.poll(said, { timeout: 60_000, message: 'what the user is told' }).toContain(told);
    await expect.soft.poll(said, { message: 'sent as a notification' }).toContain('[notification] title="Tars: startup step skipped"');
    // Open for the time that makes a start a good one, and then some: longer than a branch check takes to begin.
    await expect.poll(() => readRunState(home).shortCrashes, { timeout: 60_000, message: 'the launch holds' }).toBe(0);
    await page.waitForTimeout(5000);
    expect(app.process().exitCode, 'Tars stays open').toBeNull();
    const next = readRunState(home);
    keep({ nextLaunch: next, checksInNextLaunch: checked() - before, notice: said().split('\n').filter(l => l.startsWith('[startup] Tars:')) });
    expect.soft(next.skippedSteps, 'what the next launch skipped').toContain('traces-sweep');
    expect.soft(next.skippedSteps, 'the migration had ended').not.toContain('kanban-migrate');
    expect.soft(checked() - before, 'branches checked by the next launch').toBe(0);
    expect(next.safeMode).toBe(false);
    await app.close();
    app = null;

    // And the one after a quit sweeps again: nothing is given up.
    ({ app } = await launch());
    await app.firstWindow();
    await expect.poll(() => checked() - before, { timeout: 90_000, message: 'the launch after sweeps again' }).toBeGreaterThan(0);
    keep({ launchAfter: readRunState(home) });
  } finally {
    await app?.close().catch(() => { /* gone */ });
    await removeHome(home);
  }
});
