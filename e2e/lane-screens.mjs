import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';

/**
 * A screen and a home folder for each lane of a run that plays several specs at once (e2e/lanes.mjs), made by the global
 * setup and gone at its end. The workers find theirs in E2E_LANE_SCREENS and E2E_LANE_HOMES, which they inherit.
 */

const onPath = (name, env) => (env.PATH ?? '').split(path.delimiter)
  .map(dir => path.join(dir, name)).find(file => fs.existsSync(file));

/** One Xvfb, which picks a free display and says its number on the file descriptor it is handed. */
function startScreen(xvfb, lane, env, timeoutMs) {
  const child = spawn(xvfb, ['-displayfd', '3', '-screen', '0', '1920x1080x24', '-dpi', '96', '-nolisten', 'tcp'],
    { stdio: ['ignore', 'ignore', 'pipe', 'pipe'], env });
  const ready = new Promise((resolve, reject) => {
    let said = '';
    let display = '';
    const fail = why => reject(new Error(
      `[e2e] the screen of lane ${lane} did not start: ${why}${said ? `\n${said.trim()}` : ''}`));
    const timer = setTimeout(() => fail(`no display after ${timeoutMs} ms`), timeoutMs);
    child.stderr.on('data', chunk => { said = (said + chunk).slice(-2_000); });
    child.stdio[3].on('data', chunk => {
      display += chunk;
      if (display.includes('\n')) { clearTimeout(timer); resolve(`:${display.trim()}`); }
    });
    child.once('error', error => { clearTimeout(timer); fail(String(error)); });
    child.once('close', code => { clearTimeout(timer); fail(`Xvfb ended with ${code}`); });
  });
  return { child, ready };
}

/** Makes a screen and a home for each lane and names them to the workers. Returns what closes them. */
export async function openLaneScreens(lanes, options = {}) {
  const { platform = process.platform, env = process.env, timeoutMs = 20_000 } = options;
  if (lanes <= 1) return async () => {};
  const alone = 'Run it with --workers=1';
  if (platform !== 'linux') {
    throw new Error(`[e2e] ${lanes} specs at once would share this machine's one screen, its focus and its clipboard. `
      + `${alone}, or on Linux`);
  }
  const xvfb = onPath('Xvfb', env);
  if (!xvfb) {
    throw new Error(`[e2e] ${lanes} specs at once need a screen each, and Xvfb is not installed. `
      + `${alone}, or install xvfb`);
  }
  const manager = onPath('openbox', env);

  const homes = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-e2e-homes-'));
  const children = [];
  const stop = () => {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
  };
  // A runner that dies on the way still takes its screens with it.
  process.once('exit', stop);
  const close = async () => {
    process.removeListener('exit', stop);
    stop();
    fs.rmSync(homes, { recursive: true, force: true });
  };
  try {
    const screens = [];
    for (let lane = 0; lane < lanes; lane++) {
      const { child, ready } = startScreen(xvfb, lane, env, timeoutMs);
      children.push(child);
      screens.push(await ready);
      fs.mkdirSync(path.join(homes, String(lane)));
      if (manager) {
        const wm = spawn(manager, ['--sm-disable'], { stdio: 'ignore', env: { ...env, DISPLAY: screens[lane] } });
        wm.once('error', error => console.warn(`[e2e] no window manager in lane ${lane}: ${error}`));
        children.unshift(wm);
      }
    }
    env.E2E_LANE_SCREENS = screens.join(',');
    env.E2E_LANE_HOMES = homes;
    console.log(`[e2e] ${lanes} lanes, on the screens ${env.E2E_LANE_SCREENS}, window manager ${manager ?? 'none'}`);
    return close;
  } catch (error) {
    await close();
    throw error;
  }
}
