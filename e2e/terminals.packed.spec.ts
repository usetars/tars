import { test, expect, _electron as electron, type ElectronApplication } from '@playwright/test';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { LATEST_RELEASE, WHATS_NEW_STORAGE_KEY } from '@/data/changelog';
import { launchSandboxed, listenForErrors, markWhatsNewSeen, recordValues, removeHome, stepShot, writeNodeCli } from './fixture.mjs';
import { apiPort } from './ports.mjs';

/**
 * An agent's terminal in the packaged app (BAC-1129): the build takes the folder node-pty was compiled in out of its
 * binaries (scripts/package-text.mjs), so what is packed is no longer what every other spec runs.
 *
 * How it fails, written before the run:
 * 1. the app under test is not a packaged one, or its node-pty is not the one of the package;
 * 2. an agent started from the window opens no terminal, or what its CLI writes is not read in it;
 * 3. what is typed into the terminal does not reach the CLI, or reaches it changed;
 * 4. stop leaves the CLI running, or the agent does not read stopped;
 * 5. anything uncaught on the page.
 *
 * Needs a packaged app: TARS_PACKED_APP=<the .app, or the program on Linux>. A build Tars ships refuses to be driven (the
 * fuse on --inspect, and core/packaged-integrity.ts quits on a debugging switch), so the package is built with both
 * open, for this spec alone and never published. Skipped without it.
 * The witness: the same package whose node-pty drops what it is given to write. Red at 3.
 * The artefact: values.json (the package, what the CLI heard, its end), a picture per step, the trace (E2E_TRACE=on).
 */

const APP = process.env.TARS_PACKED_APP;

test.skip(!APP || process.platform === 'win32', 'TARS_PACKED_APP names a packaged app a test can drive (macOS, Linux)');

type Agent = { id: string; status: string; stoppedBy?: string };
type Api = { electronAPI: { agent: { start(p: { id: string; prompt: string }): Promise<unknown>; list(): Promise<Agent[]> } } };

/** The program to start: itself on Linux, the one Info.plist names in a macOS bundle. */
function program(at: string): string {
  const app = path.resolve(at);
  if (!app.endsWith('.app')) return app;
  const info = JSON.parse(execFileSync('plutil', ['-convert', 'json', '-o', '-', path.join(app, 'Contents', 'Info.plist')], { encoding: 'utf8' })) as Record<string, string>;
  return path.join(app, 'Contents', 'MacOS', info.CFBundleExecutable);
}

const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

test('an agent of the packaged app has a terminal that is read, typed into and stopped', async () => {
  test.setTimeout(180_000);
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-packed-terminal-')));
  const project = path.join(home, 'projects', 'demo');
  const dir = path.join(home, '.tars');
  const heard = path.join(home, 'heard.jsonl');
  for (const d of [project, dir]) fs.mkdirSync(d, { recursive: true });
  // The CLI: says it is there, then answers each line it is given and keeps it, with its own pid and terminal.
  const cli = writeNodeCli(path.join(home, 'stand-in-cli.cjs'), [
    `const keep = line => require('fs').appendFileSync(${JSON.stringify(heard)}, JSON.stringify(line) + '\\n');`,
    'keep({ pid: process.pid, tty: !!process.stdin.isTTY && !!process.stdout.isTTY, columns: process.stdout.columns });',
    "process.stdout.write('stand-in ready\\r\\n');",
    "require('readline').createInterface({ input: process.stdin }).on('line', line => { keep({ line }); process.stdout.write('heard: ' + line + '\\r\\n'); });",
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'agents.json'), JSON.stringify([{
    id: 'packed', name: 'Packed Agent', character: 'robot', provider: 'claude', status: 'idle', role: 'worker',
    projectPath: project, skills: [], cliPath: cli, permissionMode: 'normal',
    createdAt: '2026-12-23T08:00:00.000Z', lastActivity: '2026-12-23T08:00:00.000Z',
  }], null, 2));
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify([project]));
  fs.writeFileSync(path.join(dir, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));
  fs.writeFileSync(path.join(dir, 'app-settings.json'), JSON.stringify({ autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9' }));

  const values: Record<string, unknown> = {};
  const keep = (more: Record<string, unknown>) => { Object.assign(values, more); recordValues(values); };
  const lines = () => (fs.existsSync(heard) ? fs.readFileSync(heard, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as { pid?: number; tty?: boolean; columns?: number; line?: string }) : []);
  const errors: string[] = [];
  let app: ElectronApplication | undefined;
  try {
    app = await launchSandboxed(electron, home, {
      executablePath: program(APP!),
      env: { DOROTHY_API_PORT: apiPort(31500), DOROTHY_E2E: '1' },
    });
    const page = await app.firstWindow();
    listenForErrors(page, errors);
    await markWhatsNewSeen(page, WHATS_NEW_STORAGE_KEY, String(LATEST_RELEASE.id));
    await page.setViewportSize({ width: 1440, height: 900 });

    // 1.
    const built = await app.evaluate(({ app: running }) => ({
      packaged: running.isPackaged,
      archive: running.getAppPath(),
    }));
    keep({ built });
    expect(built.packaged, 'a packaged app').toBe(true);
    expect(built.archive).toMatch(/app\.asar$/);

    // 2.
    await page.goto('app://-/agents', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => !!(window as unknown as Partial<Api>).electronAPI);
    await page.locator('[data-agent-card="packed"]').click({ position: { x: 24, y: 14 } });
    const win = page.getByRole('dialog');
    await expect(win).toBeVisible();
    await page.evaluate(() => (window as unknown as Api).electronAPI.agent.start({ id: 'packed', prompt: '' }));
    await expect(win.locator('.xterm-rows'), 'what the CLI writes is read').toContainText('stand-in ready', { timeout: 30_000 });
    const [cliStart] = lines();
    keep({ cliStart });
    expect(cliStart.tty, 'the CLI is on a terminal').toBe(true);
    // 1. Read once a terminal is open: node-pty is loaded by then, whenever the app loads it.
    const pty = await app.evaluate(() => Object.keys(process.mainModule!.require('node:module')._cache as Record<string, unknown>).filter(f => /node-pty.*\.node$/.test(f)));
    keep({ pty });
    expect(pty.length, 'its node-pty is loaded').toBeGreaterThan(0);
    for (const file of pty) expect(file.startsWith(path.dirname(built.archive)), `${file} is the package's`).toBe(true);
    await stepShot(page, '01-read');

    // 3.
    await win.locator('.xterm-screen').click();
    await page.keyboard.type('typed in the package, 42', { delay: 20 });
    await page.keyboard.press('Enter');
    await expect.poll(() => lines().filter(l => l.line !== undefined).map(l => l.line), { timeout: 15_000, message: 'the CLI hears the line as typed' }).toEqual(['typed in the package, 42']);
    await expect(win.locator('.xterm-rows'), 'and its answer is read').toContainText('heard: typed in the package, 42', { timeout: 10_000 });
    keep({ heard: lines() });
    await stepShot(page, '02-typed');

    // 4.
    expect(alive(cliStart.pid!), 'the CLI runs before the stop').toBe(true);
    await win.getByRole('button', { name: 'stop', exact: true }).click();
    await expect.poll(() => alive(cliStart.pid!), { timeout: 20_000, message: 'stop ends the CLI' }).toBe(false);
    const status = async () => (await page.evaluate(() => (window as unknown as Api).electronAPI.agent.list())).find(a => a.id === 'packed')?.status;
    await expect.poll(status, { timeout: 10_000 }).toBe('stopped');
    keep({ stopped: await status() });
    await stepShot(page, '03-stopped');

    keep({ errors });
    expect(errors, errors.join('\n')).toEqual([]);
  } finally {
    await app?.close().catch(() => undefined);
    await removeHome(home);
  }
});
