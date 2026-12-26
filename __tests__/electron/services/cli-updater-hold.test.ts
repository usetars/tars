import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('fs', async (importOriginal) => (await import('../../setup/slow-disk')).slowDisk(await importOriginal<typeof import('fs')>()));

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { classifyInstall } from '../../../electron/services/cli-updater';
import { HOLD_MAX_MS, steadyHold } from '../../setup/longest-hold';
import { disk } from '../../setup/slow-disk';

/**
 * How a CLI is installed is read off the first lines of its launcher, whatever the size of the program there
 * (BAC-1241): a CLI may be one file of several hundred megabytes, and each is looked at every half hour and before a
 * session starts.
 *
 * How it fails, written before the code:
 * 1. The whole program is read for its first lines, and the main process waits for it.
 * 2. A launcher shorter than what is read is not recognised, or one whose first lines are followed by more is not.
 * 3. A file that cannot be read stops the update, where it is only an install Tars does not know.
 */

let home: string;
beforeEach(() => { home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tars-cli-hold-'))); });
afterEach(() => { disk.slow = false; fs.rmSync(home, { recursive: true, force: true }); });

const program = (name: string, content: string | Buffer) => {
  const file = path.join(home, name);
  fs.writeFileSync(file, content, { mode: 0o755 });
  return file;
};

describe.skipIf(process.platform === 'win32')('how a CLI is installed', () => {
  it('1. a program of 32 MB is told without reading it whole', async () => {
    const file = program('big', Buffer.alloc(32 * 1024 * 1024, 0x20));
    disk.slow = true;
    let kind = '';
    expect(await steadyHold(() => {}, () => { kind = classifyInstall(file).kind; })).toBeLessThan(HOLD_MAX_MS);
    expect(kind).toBe('other');
  }, 30_000);

  it("2. qwen's launcher is known, short or followed by more", () => {
    const root = path.join(home, 'lib', 'qwen-code');
    fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({ name: '@qwen-code/qwen-code', version: '0.25.2' }));
    fs.writeFileSync(path.join(root, 'bin', 'qwen'), '');
    const script = `#!/usr/bin/env sh\nexec '${path.join(root, 'bin', 'qwen')}' "$@"\n`;
    for (const content of [script, `${script}${'# more\n'.repeat(5000)}`]) {
      expect(classifyInstall(program('qwen', content))).toMatchObject({ kind: 'qwen-standalone', root, version: '0.25.2' });
    }
  });

  it.skipIf(process.getuid?.() === 0)('3. a file that cannot be read is an install Tars does not know', () => {
    const file = program('closed', 'x');
    fs.chmodSync(file, 0o111);
    expect(classifyInstall(file).kind).toBe('other');
  });
});
