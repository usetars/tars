import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { shHooksNotShipped } from '../setup/platform-limits';

/**
 * BAC-929, the hooks' logs: hooks.log and hooks-debug.log under the data folder's logs/, appended to by every hook of
 * every agent, were never cut (32.5 MB and 13 MB on the owner's Mac on 18/12), and Spotlight read them again at each
 * line. Every way it can fail, written before the code:
 * L1. A log past its cap goes on growing, from the shell hooks (tars-hook.sh) or the node ones (tars-hook-lib.mjs).
 * L2. Turning it loses the lines a reader still needs: more than the one log before it is kept, or none is.
 * L3. A log under its cap is moved.
 */

const HOOKS = path.join(__dirname, '../../hooks');
const CAP = 1024 * 1024;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-hook-log-cap-'));
const home = path.join(tmp, 'home');
const logs = path.join(home, '.tars', 'logs');

beforeEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
  fs.mkdirSync(logs, { recursive: true });
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const fill = (file: string, size: number, mark: string) => fs.writeFileSync(file, `${mark}\n${'x'.repeat(size - mark.length - 1)}`);

describe('the node hooks (tars-hook-lib.mjs)', () => {
  it('L1, L2. turn a log past its cap into <log>.1, over the one before, and start a new one', async () => {
    const lib = await import(path.join(HOOKS, 'tars-hook-lib.mjs')) as { appendLog: (file: string, line: string) => void; HOOK_LOG_MAX: number };
    expect(lib.HOOK_LOG_MAX).toBe(CAP);
    const log = path.join(logs, 'hooks.log');
    fs.writeFileSync(`${log}.1`, 'the turn before last\n');
    fill(log, CAP + 10, 'the last turn');

    lib.appendLog(log, 'a new line');

    expect(fs.readFileSync(log, 'utf8')).toBe('a new line\n');
    expect(fs.readFileSync(`${log}.1`, 'utf8').startsWith('the last turn\n')).toBe(true);
    expect(fs.readdirSync(logs).sort()).toEqual(['hooks.log', 'hooks.log.1']);
  });

  it('L3. leave a log under its cap where it is', async () => {
    const lib = await import(path.join(HOOKS, 'tars-hook-lib.mjs')) as { appendLog: (file: string, line: string) => void };
    const log = path.join(logs, 'hooks-debug.log');
    fill(log, CAP - 100, 'under');
    lib.appendLog(log, 'one more');
    expect(fs.existsSync(`${log}.1`)).toBe(false);
    expect(fs.readFileSync(log, 'utf8').endsWith('one more\n')).toBe(true);
  });
});

describe.skipIf(shHooksNotShipped())('the shell hooks (tars-hook.sh)', () => {
  it('L1, L2, L3. turn each log past its cap as they start, and leave one under it', () => {
    fill(path.join(logs, 'hooks.log'), CAP + 10, 'over');
    fill(path.join(logs, 'hooks-debug.log'), CAP - 100, 'under');

    const run = spawnSync('bash', ['-c', `source "${path.join(HOOKS, 'tars-hook.sh')}"; echo "[now] a new line" >> "$HOOK_LOG"`], {
      env: { PATH: process.env.PATH ?? '', HOME: home },
      encoding: 'utf8',
    });

    expect(run.status, run.stderr).toBe(0);
    expect(fs.readFileSync(path.join(logs, 'hooks.log'), 'utf8')).toBe('[now] a new line\n');
    expect(fs.readFileSync(path.join(logs, 'hooks.log.1'), 'utf8').startsWith('over\n')).toBe(true);
    expect(fs.existsSync(path.join(logs, 'hooks-debug.log.1'))).toBe(false);
    expect(fs.statSync(path.join(logs, 'hooks-debug.log')).size).toBe(CAP - 100);
  });
});
