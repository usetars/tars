import { test, expect } from '@playwright/test';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { spawn, spawnSync, type ChildProcess } from 'child_process';
import { inheritable, recordValues, removeHome } from './fixture.mjs';
import { apiPort } from './ports.mjs';

/**
 * Three launches of a packaged Tars from three folders, each gone before the next, over the hooks an older Tars left,
 * on a HOME with a space: the hooks Tars wires are one per event, this launch's, and each runs (#902, BAC-714; QA,
 * 13/12, t-9cd52969). The real app, not a development run: only a packaged build gets a `…/resources/app.asar` for its
 * path and its hooks in `…/app.asar.unpacked/hooks`, the shapes #902 recognises for a folder that is gone.
 *
 * How it fails:
 * 1. A launch does not wire its hooks: the CLIs' settings do not name this launch's hooks folder.
 * 2. A hook of a folder that is gone stays beside the new one (an older Tars's AppImage mount, or this test's own
 *    earlier launch): one dead hook more per launch (the Audit's NO-MERGE of #902 at 3cbcd8f632).
 * 3. An event has no Tars hook, or two.
 * 4. A user's own script of a Tars hook's name, in a folder that is gone too, is taken for Tars's and removed, or doubled.
 * 5. A hook does not run from a folder whose path holds a space ("…/Tars Sandbox.app/Contents/…"), or with the HOME's
 *    space: the shell cuts the path ("/bin/sh: …: No such file or directory"), and no script starts.
 *
 * The build: TARS_PACKED_LINUX names the folder `electron-builder --dir --linux` wrote (linux-unpacked), its executable
 * TARS_PACKED_LINUX_EXE (tars-sandbox unless given). It is copied, then moved in turn:
 *   1. an AppImage's mount, <tmp>/.mount_TarsQa<x>A, unmounted after (moved away);
 *   2. "<root>/Tars Sandbox.app/Contents", a space in it, moved away after;
 *   3. a new mount, <tmp>/.mount_TarsQa<x>B.
 * Each launch is the executable started as scripts/sandbox.sh starts it (a test build refuses --inspect and the remote
 * debugging port, #864, so it is spawned, as e2e/sandbox-build.packed.spec.ts does), on a sandbox HOME named
 * "home with space". Its hooks are read in ~/.claude/settings.json and ~/.gemini/settings.json once its API answers,
 * then each is run the way the CLIs run one, `/bin/sh -c <command>`, a probe in BASH_ENV writing the script bash ran.
 * Red with main's build (bare paths: a dead hook left, the space cut) and with PACKAGED_TARS turned off.
 * Artefact: values.json, the seeded table, each launch's folder, tables and runs. Linux only: the build is Linux's.
 */

const BUILT = process.env.TARS_PACKED_LINUX ? path.resolve(process.env.TARS_PACKED_LINUX) : '';
const EXE = process.env.TARS_PACKED_LINUX_EXE ?? 'tars-sandbox';
test.skip(process.platform !== 'linux' || !BUILT, 'TARS_PACKED_LINUX names the folder electron-builder --dir --linux wrote (Linux)');

type Hook = { command?: string };
type Table = Record<string, Array<{ hooks?: Hook[] }> | undefined>;
type Wired = { cli: string; event: string; command: string };
type Run = { cli: string; event: string; command: string; status: number | null; signal: string | null; stderr: string; started: string | null };

const CLAUDE_HOOKS: Array<[string, string, string | undefined]> = [
  ['PostToolUse', 'post-tool-use.sh', '*'], ['Stop', 'on-stop.sh', undefined], ['StopFailure', 'stop-failure.sh', undefined],
  ['SessionStart', 'session-start.sh', '*'], ['SessionEnd', 'session-end.sh', '*'], ['Notification', 'notification.sh', '*'],
  ['PermissionRequest', 'permission-request.sh', undefined], ['TaskCompleted', 'task-completed.sh', undefined],
  ['UserPromptSubmit', 'user-prompt-submit.sh', undefined],
];
const GEMINI_HOOKS: Array<[string, string, string | undefined]> = [
  ['AfterTool', 'gemini/post-tool-use.sh', '*'], ['AfterAgent', 'gemini/on-stop.sh', undefined],
  ['SessionStart', 'gemini/session-start.sh', '*'], ['SessionEnd', 'gemini/session-end.sh', '*'],
  ['Notification', 'gemini/notification.sh', '*'], ['BeforeAgent', 'gemini/user-prompt-submit.sh', undefined],
];

const readJson = (file: string) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
};
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const commandsOf = (table: Table | undefined) =>
  Object.entries(table ?? {}).flatMap(([event, entries]) =>
    (entries ?? []).flatMap(entry => (entry.hooks ?? []).map(hook => ({ event, command: String(hook.command) }))));
/** The hooks folder of a packaged Tars at `place`: beside its archive, as Linux's build lays it out. */
const hooksAt = (place: string) => path.join(place, 'resources', 'app.asar.unpacked', 'hooks');

async function apiAnswers(port: string, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const ok = await new Promise<boolean>((resolve) => {
      const req = http.get({ host: '127.0.0.1', port: Number(port), path: '/api/health', timeout: 500 }, (res) => { res.resume(); resolve(res.statusCode === 200); });
      req.on('error', () => resolve(false));
      req.on('timeout', () => { req.destroy(); resolve(false); });
    });
    if (ok) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

/** The app and what it started, ended: its process group (spawned detached), TERM then KILL. */
async function stopped(child: ChildProcess): Promise<void> {
  const group = (signal: NodeJS.Signals) => { try { if (child.pid) process.kill(-child.pid, signal); } catch { /* gone */ } };
  if (child.exitCode === null && child.signalCode === null) group('SIGTERM');
  for (let i = 0; i < 100 && child.exitCode === null && child.signalCode === null; i++) await new Promise((r) => setTimeout(r, 100));
  group('SIGKILL');
}

test('three launches of the packaged Tars from three folders, each gone before the next, on a HOME with a space, leave one working Tars hook per event', async () => {
  test.setTimeout(10 * 60_000);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-hooks-packed-')));
  const home = path.join(root, 'home with space');
  const data = path.join(home, '.tars');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'app-settings.json'), JSON.stringify({
    statusLineEnabled: true, autoStartAgentsOnLaunch: false, ollamaBaseUrl: 'http://127.0.0.1:9',
  }));
  fs.writeFileSync(path.join(data, 'hermes-connection.json'), JSON.stringify({ mode: 'local', localPort: 9, authMode: 'token' }));

  const rnd = path.basename(root).slice(-6);
  const tmp = path.dirname(root);
  const places = [
    path.join(tmp, `.mount_TarsQa${rnd}A`),
    path.join(root, 'Tars Sandbox.app', 'Contents'),
    path.join(tmp, `.mount_TarsQa${rnd}B`),
  ];
  const staleHooks = hooksAt(path.join(tmp, `.mount_TarsQa${rnd}0`));
  const userScript = path.join(root, 'gone', 'scripts', 'hooks', 'on-stop.sh');
  for (const p of [path.dirname(path.dirname(path.dirname(staleHooks))), userScript, ...places]) expect(fs.existsSync(p), `${p} is not there`).toBe(false);
  expect(fs.existsSync(path.join(BUILT, EXE)), `the build's executable, ${path.join(BUILT, EXE)}`).toBe(true);

  // What an older Tars left: its hooks bare, at an AppImage mount that is gone; and the user's own on-stop.sh.
  const seedTable = (list: Array<[string, string, string | undefined]>, timeout: number) => Object.fromEntries(list.map(
    ([event, rel, matcher]) => [event, [{ ...(matcher ? { matcher } : {}), hooks: [{ type: 'command', command: `${staleHooks}/${rel}`, timeout }] }]]));
  const claudeSeed = seedTable(CLAUDE_HOOKS, 30);
  claudeSeed.Stop.push({ hooks: [{ type: 'command', command: userScript, timeout: 5 }] });
  const geminiSeed = seedTable(GEMINI_HOOKS, 10000);
  const claudeFile = path.join(home, '.claude', 'settings.json');
  const geminiFile = path.join(home, '.gemini', 'settings.json');
  fs.mkdirSync(path.dirname(claudeFile), { recursive: true });
  fs.mkdirSync(path.dirname(geminiFile), { recursive: true });
  fs.writeFileSync(claudeFile, JSON.stringify({ hooks: claudeSeed }, null, 2));
  fs.writeFileSync(geminiFile, JSON.stringify({ hooks: geminiSeed }, null, 2));

  const wiredNow = (): Wired[] => [
    ...commandsOf(readJson(claudeFile)?.hooks as Table).map(c => ({ cli: 'claude', ...c })),
    ...commandsOf(readJson(geminiFile)?.hooks as Table).map(c => ({ cli: 'gemini', ...c })),
  ];
  const tarsPerEvent = (wired: Wired[]) => [
    ...CLAUDE_HOOKS.map(([event, rel]) => ({ cli: 'claude', event, rel })),
    ...GEMINI_HOOKS.map(([event, rel]) => ({ cli: 'gemini', event, rel })),
  ].map(({ cli, event, rel }) => ({
    cli, event, rel,
    commands: wired.filter(w => w.cli === cli && w.event === event && w.command !== userScript && w.command.includes(`/hooks/${rel}`))
      .map(w => w.command),
  }));
  const probeLog = path.join(root, 'started.log');
  const probe = path.join(root, 'probe.bash');
  fs.writeFileSync(probe, '{ ps -ww -o args= -p $$ 2>/dev/null || tr \'\\0\' \' \' < /proc/$$/cmdline; echo; } >> "$TARS_E2E_PROBE_LOG"\n');
  /** Each Tars hook of a launch, run the way the CLIs run one, while its folder is there. */
  const runAll = (perEvent: ReturnType<typeof tarsPerEvent>): Run[] => perEvent.flatMap(({ cli, event, commands }) => commands.map((command) => {
    fs.writeFileSync(probeLog, '');
    const r = spawnSync('/bin/sh', ['-c', command], {
      input: JSON.stringify({ session_id: 'e2e-hooks-packed', hook_event_name: event, cwd: home }),
      encoding: 'utf8',
      timeout: 30_000,
      env: { PATH: process.env.PATH, HOME: home, BASH_ENV: probe, TARS_E2E_PROBE_LOG: probeLog, CLAUDE_MGR_API_URL: 'http://127.0.0.1:9' },
    });
    const started = fs.readFileSync(probeLog, 'utf8').split('\n').filter(Boolean);
    return { cli, event, command, status: r.status, signal: r.signal, stderr: (r.stderr ?? '').slice(0, 400), started: started[0] ?? null };
  }));

  const launches: Array<{ place: string; started: boolean; said: string; wired: Wired[]; perEvent: ReturnType<typeof tarsPerEvent>; runs: Run[] }> = [];
  // The build is copied once (the tree's copy stays for the other passes), then moved: each place is gone once the
  // next launch has it, as an AppImage's mount is once it quits, or a Tars.app the user moved.
  let at = path.join(root, 'build');
  fs.cpSync(BUILT, at, { recursive: true, verbatimSymlinks: true });
  try {
    for (const [i, place] of places.entries()) {
      fs.mkdirSync(path.dirname(place), { recursive: true });
      fs.renameSync(at, place);
      at = place;
      // "<root>/Tars Sandbox.app", left empty by the move after launch 2: gone with it.
      for (const earlier of places.slice(0, i)) {
        for (let d = path.dirname(earlier); d.startsWith(root + path.sep) && fs.existsSync(d) && fs.readdirSync(d).length === 0; d = path.dirname(d)) fs.rmdirSync(d);
      }
      const port = apiPort(31525 + i);
      const child = spawn(path.join(place, EXE), [`--user-data-dir=${path.join(home, 'electron-profile')}`], {
        env: { ...inheritable(process.env), HOME: home, CFFIXED_USER_HOME: home, DOROTHY_API_PORT: port, DOROTHY_E2E: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
      });
      let said = '';
      child.stdout?.on('data', (d) => { said += d; });
      child.stderr?.on('data', (d) => { said += d; });
      let started = false;
      let runs: Run[] = [];
      try {
        started = await apiAnswers(port, 120_000);
        // Wired at launch: this place's hooks, for the last event of each CLI's list.
        const mine = hooksAt(place);
        await expect.poll(() => [
          JSON.stringify(readJson(claudeFile)?.hooks?.UserPromptSubmit ?? []).includes(path.join(mine, 'user-prompt-submit.sh')),
          JSON.stringify(readJson(geminiFile)?.hooks?.BeforeAgent ?? []).includes(path.join(mine, 'gemini', 'user-prompt-submit.sh')),
        ], { timeout: 60_000, message: `launch ${i + 1} wired its hooks` }).toEqual([true, true]);
      } finally {
        const wired = wiredNow();
        const perEvent = tarsPerEvent(wired);
        if (started) runs = runAll(perEvent);
        await stopped(child);
        launches.push({ place, started, said: said.slice(-1500), wired, perEvent, runs });
      }
    }
  } finally {
    recordValues({ built: BUILT, exe: EXE, staleHooks, userScript, seeded: { claude: claudeSeed, gemini: geminiSeed }, launches });
    fs.rmSync(at, { recursive: true, force: true });
  }

  expect(launches).toHaveLength(places.length);
  const gone = [staleHooks, ...places.slice(0, -1).map(hooksAt)];
  for (const [i, launch] of launches.entries()) {
    const what = `launch ${i + 1}, from ${launch.place}`;
    const mine = hooksAt(launch.place);
    expect(launch.started, `${what}: its API answered`).toBe(true);
    // 2. No hook of a folder that is gone, in either file.
    expect(launch.wired.filter(w => gone.slice(0, i + 1).some(g => w.command.includes(g)) && !w.command.includes(mine)), `${what}: a hook of a gone folder is left`).toEqual([]);
    // 1, 3. One Tars hook per event, this launch's.
    for (const { cli, event, rel, commands } of launch.perEvent) {
      expect(commands, `${what}, ${cli} ${event}: one Tars hook`).toHaveLength(1);
      expect(commands[0], `${what}, ${cli} ${event}`).toContain(path.join(mine, rel));
    }
    // 4. The user's own script stays, once, where it was.
    expect(launch.wired.filter(w => w.command === userScript), what).toEqual([{ cli: 'claude', event: 'Stop', command: userScript }]);
    // 5. Each runs: its script, at the path Tars meant, the space kept.
    expect(launch.runs, what).toHaveLength(CLAUDE_HOOKS.length + GEMINI_HOOKS.length);
    for (const run of launch.runs) {
      const said = `${what}: ${run.cli} ${run.event}: ${run.command}\n${run.stderr}`;
      expect(run.stderr, said).not.toMatch(/^(\/bin\/)?sh: /m);
      expect(run.signal, said).toBeNull();
      expect(run.started, said).toMatch(new RegExp(`bash ${escape(mine + path.sep)}\\S`));
    }
  }
  await removeHome(root);
});
