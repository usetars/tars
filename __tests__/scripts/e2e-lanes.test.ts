import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { LANE_STEP, laneHome, laneOffset, laneScreen } from '../../e2e/lanes.mjs';
import { openLaneScreens } from '../../e2e/lane-screens.mjs';
import { whatIsMissing } from '../../e2e/preflight.mjs';

/**
 * Several E2E specs at once in one run (`npx playwright test --workers=4`, BAC-1123): each of Playwright's workers is a
 * lane, with ports and a screen of its own (e2e/lanes.mjs), over the one `next dev`.
 *
 * How it fails, written before the code (23/12):
 * 1. Two lanes take the same port, and the second app never starts: 47 bases are used by more than one spec.
 * 2. A lane's ports reach those the system hands out by itself (32768 and up on Linux), where they are taken at random.
 * 3. A run of one lane moves from the ports it always had, or a lane looks for `next dev` at a port of its own.
 * 4. A live spec's stand-in (`31965 + PORT_OFFSET`) stays on the first lane's port while its app moves.
 * 5. The port another run holds in the third lane is not seen before the first spec.
 * 6. Two lanes share a screen: the window opened last takes the other's focus and its clipboard.
 * 7. A machine that cannot give each lane its screen (macOS, Windows, a Linux without Xvfb) runs them all the same,
 *    and the reds are blamed on the specs.
 * 8. A screen outlives its run.
 * 9. A screen that does not start is waited for without end, or leaves those started before it.
 * 10. A run of one lane needs Xvfb.
 * 11. The global setup imports, itself or through another file, one the config imports: Playwright hands it the module
 *    without its exports and no spec starts (seen on 1.62.1, 23/12, on this change's first writing).
 * 12. Two lanes share the runner's home folder, and what one spec's tools write there is read by another's.
 * 13. A lane's home outlives its run, or a run of one lane leaves the home it was given.
 */

const REPO = path.resolve(__dirname, '..', '..');
const LANES = 8;

/** Every five-digit port base the repository's specs give apiPort or add to PORT_OFFSET. */
function bases(): number[] {
  const found = new Set<number>();
  for (const file of fs.readdirSync(path.join(REPO, 'e2e')).filter(f => f.endsWith('.spec.ts'))) {
    const text = fs.readFileSync(path.join(REPO, 'e2e', file), 'utf8');
    for (const [, call] of text.matchAll(/apiPort\(([^)]*)\)/g)) for (const [base] of call.matchAll(/\b\d{5}\b/g)) found.add(Number(base));
    for (const [line] of text.matchAll(/^.*\+ PORT_OFFSET.*$/gm)) for (const [base] of line.matchAll(/\b\d{5}\b/g)) found.add(Number(base));
  }
  return [...found].sort((a, b) => a - b);
}

/** What e2e/ports.mjs says in a process of its own, as a worker of Playwright's reads it. */
function portsIn(env: Record<string, string>) {
  const script = `import(${JSON.stringify(pathToFileURL(path.join(REPO, 'e2e', 'ports.mjs')).href)})`
    + '.then(p => console.log(JSON.stringify({ dev: p.DEV_URL, api: p.apiPort(31500), stub: 31965 + p.PORT_OFFSET })))';
  const rest = { ...process.env };
  for (const name of ['TEST_PARALLEL_INDEX', 'E2E_PORT_OFFSET', 'DOROTHY_DEV_URL']) delete rest[name];
  const r = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', env: { ...rest, ...env } });
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(r.stdout) as { dev: string; api: string; stub: number };
}

describe('the ports of a lane', () => {
  it('1. a lane never meets another, whatever the specs they run', () => {
    const all = bases();
    expect(all.length).toBeGreaterThan(100);
    // An app takes its base and the two ports after it.
    expect(all[all.length - 1] + 2 - all[0]).toBeLessThan(LANE_STEP);
  });

  it('2. every lane stays under the ports the system hands out, and above the reserved ones', () => {
    const all = bases();
    for (let lane = 0; lane < LANES; lane++) {
      expect(all[all.length - 1] + 2 + laneOffset(lane)).toBeLessThan(32768);
      expect(all[0] + laneOffset(lane)).toBeGreaterThan(1024);
    }
  });

  it('3. one lane keeps the ports it always had, and every lane opens the same page server', () => {
    expect(portsIn({})).toEqual({ dev: 'http://localhost:3100', api: '31500', stub: 31965 });
    expect(portsIn({ TEST_PARALLEL_INDEX: '0', E2E_PORT_OFFSET: '40' })).toEqual({ dev: 'http://localhost:3140', api: '31540', stub: 32005 });
    expect(portsIn({ TEST_PARALLEL_INDEX: '2', E2E_PORT_OFFSET: '40' }).dev).toBe('http://localhost:3140');
  });

  it('4. an app and the stand-in beside it move together', () => {
    const { api, stub } = portsIn({ TEST_PARALLEL_INDEX: '2', E2E_PORT_OFFSET: '40' });
    expect(Number(api)).toBe(31540 + laneOffset(2));
    expect(stub).toBe(32005 + laneOffset(2));
  });

  it('5. a port held in the third lane is said before the first spec, for a run that has one', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-lanes-'));
    const server = net.createServer();
    try {
      await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', () => resolve()); });
      const { port } = server.address() as net.AddressInfo;
      fs.mkdirSync(path.join(root, 'e2e'));
      fs.writeFileSync(path.join(root, 'e2e', 'one.spec.ts'), 'const port = apiPort(31500);\n');
      const offset = port - 31500 - laneOffset(2);
      const ask = (lanes: number) => whatIsMissing({ root, args: ['test'], offset, lanes, laneStep: LANE_STEP });
      expect(await ask(2)).toEqual([]);
      expect(await ask(3)).toEqual([expect.stringContaining(`port ${port} is already taken, and e2e/one.spec.ts`)]);
    } finally {
      await new Promise<void>(resolve => { server.close(() => resolve()); });
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

it('11. the global setup shares no file with the config', () => {
  const reach = (file: string, seen = new Set<string>()): Set<string> => {
    if (seen.has(file)) return seen;
    seen.add(file);
    for (const [, to] of fs.readFileSync(file, 'utf8').matchAll(/^import .* from '(\.[^']+)';$/gm)) reach(path.join(path.dirname(file), to), seen);
    return seen;
  };
  const config = reach(path.join(REPO, 'playwright.config.ts'));
  const setup = reach(path.join(REPO, 'e2e', 'global-setup.mjs'));
  expect([...config].map(f => path.basename(f)).sort()).toEqual(['lanes.mjs', 'playwright.config.ts', 'ports.mjs']);
  expect(setup.size).toBeGreaterThan(2);
  expect([...setup].filter(f => config.has(f))).toEqual([]);
});

describe('the screen of a lane', () => {
  let bin: string;
  const pids = () => (fs.existsSync(path.join(bin, 'pids')) ? fs.readFileSync(path.join(bin, 'pids'), 'utf8').trim().split('\n').map(Number) : []);
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  /** A stand-in of Xvfb: writes the next free screen's number where -displayfd says, and stays. */
  const xvfb = (body: string) => fs.writeFileSync(path.join(bin, 'Xvfb'), `#!/bin/sh\necho $$ >> ${bin}/pids\n${body}\n`, { mode: 0o755 });
  const NEXT = 'n=$(wc -l < "$(dirname "$0")/pids" | tr -d " ")\necho $((90 + n)) >&3\nexec 3>&-\nexec sleep 60';

  beforeEach(() => {
    bin = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-lane-screens-'));
    // Ahead of the machine's own on the PATH: a window manager that says where it was started.
    fs.writeFileSync(path.join(bin, 'openbox'), `#!/bin/sh\necho "$DISPLAY" >> ${bin}/managers\n`, { mode: 0o755 });
  });
  afterEach(() => {
    for (const pid of pids()) if (alive(pid)) process.kill(pid, 'SIGKILL');
    fs.rmSync(bin, { recursive: true, force: true });
  });
  const env = () => ({ PATH: `${bin}${path.delimiter}/usr/bin${path.delimiter}/bin` }) as Record<string, string | undefined>;

  it.skipIf(process.platform === 'win32')('6, 8. each lane has its own, gone when the run ends', async () => {
    xvfb(NEXT);
    const given = env();
    const close = await openLaneScreens(3, { platform: 'linux', env: given });
    expect([0, 1, 2].map(lane => laneScreen({ ...given, TEST_PARALLEL_INDEX: String(lane) }))).toEqual([':91', ':92', ':93']);
    expect(pids().filter(alive)).toHaveLength(3);
    await expect.poll(() => fs.readFileSync(path.join(bin, 'managers'), 'utf8').trim().split('\n').sort()).toEqual([':91', ':92', ':93']);
    await close();
    await expect.poll(() => pids().filter(alive), { timeout: 5_000 }).toEqual([]);
  });

  it('6. a worker with no screen made for it keeps the one it was given', () => {
    expect(laneScreen({ DISPLAY: ':5', TEST_PARALLEL_INDEX: '0' })).toBe(':5');
    expect(laneScreen({})).toBeUndefined();
  });

  it.skipIf(process.platform === 'win32')('12, 13. each lane has a home of its own, empty, gone when the run ends', async () => {
    xvfb(NEXT);
    const given = env();
    const close = await openLaneScreens(3, { platform: 'linux', env: given });
    const homes = [0, 1, 2].map(lane => laneHome({ ...given, TEST_PARALLEL_INDEX: String(lane) })!);
    expect(new Set(homes).size).toBe(3);
    for (const home of homes) expect(fs.readdirSync(home)).toEqual([]);
    await close();
    expect(homes.filter(home => fs.existsSync(home))).toEqual([]);
    expect(laneHome({ HOME: '/somewhere', TEST_PARALLEL_INDEX: '0' })).toBe('/somewhere');
  });

  it('7. refused where the lanes would share one', async () => {
    for (const platform of ['darwin', 'win32']) {
      await expect(openLaneScreens(2, { platform, env: env() })).rejects.toThrow(/one screen.*--workers=1/s);
    }
    await expect(openLaneScreens(2, { platform: 'linux', env: { PATH: path.join(bin, 'nothing') } })).rejects.toThrow(/Xvfb.*--workers=1/s);
  });

  it.skipIf(process.platform === 'win32')('9. a screen that does not start is said, and the others are closed', async () => {
    xvfb(`if [ "$(wc -l < ${bin}/pids | tr -d ' ')" -ge 2 ]; then echo "no room" >&2; exit 1; fi\n${NEXT}`);
    await expect(openLaneScreens(3, { platform: 'linux', env: env() })).rejects.toThrow(/screen of lane 2.*no room/s);
    await expect.poll(() => pids().filter(alive), { timeout: 5_000 }).toEqual([]);
    xvfb('exec sleep 60');
    await expect(openLaneScreens(2, { platform: 'linux', env: env(), timeoutMs: 300 })).rejects.toThrow(/screen of lane 1.*300 ms/s);
  });

  it('10. one lane asks for nothing, on any system', async () => {
    for (const platform of ['darwin', 'win32', 'linux']) {
      const given: Record<string, string | undefined> = { PATH: bin, DISPLAY: ':5' };
      const close = await openLaneScreens(1, { platform, env: given });
      expect(given).toEqual({ PATH: bin, DISPLAY: ':5' });
      await close();
    }
  });
});
