import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

/**
 * The snapshot of an agent's checkout, taken as each traced turn begins, leaves the main process to the rest of Tars
 * however many files the checkout holds that git does not know or finds changed (BAC-1241).
 *
 * How it fails, written before the code:
 * 1. The files are read and hashed in one go: everything waits for as long as the disk takes.
 * 2. Several agents begin a turn together, and their slices add up.
 * 3. Shared, the snapshot says something else: another tree hash, a file missing, or bytes that are not its id's.
 * 4. A file that goes while the snapshot is taken fails it, where it only counts as deleted.
 * The disk here answers each reading in a millisecond, so the measure does not depend on the machine's.
 */

const slow = vi.hoisted(() => ({ ms: 0, onRead: undefined as undefined | ((file: string) => void) }));
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  const late = <A extends unknown[], R>(read: (...args: A) => R) => (...args: A): R => {
    const end = performance.now() + slow.ms;
    while (performance.now() < end) { /* the disk */ }
    slow.onRead?.(String(args[0]));
    return read(...args);
  };
  const disk = { readFileSync: late(actual.readFileSync as never), lstatSync: late(actual.lstatSync as never) };
  return { ...actual, ...disk, default: { ...actual, ...disk } };
});

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash } from 'crypto';
import { execFileSync } from 'child_process';
import { snapshotWorkspace } from '../../electron/services/workspace-snapshot';
import { HOLD_MAX_MS, longestHold } from '../setup/longest-hold';

const FILES = 400;
let dir: string;
const git = (...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgSign=false', ...args]);

beforeEach(() => {
  slow.ms = 0;
  slow.onRead = undefined;
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tars-snapshot-hold-')));
  execFileSync('git', ['init', '-q', dir]);
  fs.writeFileSync(path.join(dir, 'known.txt'), 'known\n');
  git('add', 'known.txt');
  git('commit', '-qm', 'one');
  for (let i = 0; i < FILES; i++) {
    fs.mkdirSync(path.join(dir, `d${i % 20}`), { recursive: true });
    fs.writeFileSync(path.join(dir, `d${i % 20}`, `f${i}.txt`), `file ${i}\n`);
  }
});
afterEach(() => {
  slow.ms = 0;
  slow.onRead = undefined;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('the snapshot of a checkout with many files git does not know', () => {
  it('1 and 3. is taken without keeping the main process, and is the same', async () => {
    const quick = await snapshotWorkspace(dir);
    slow.ms = 1;
    let shot = quick;
    expect(await longestHold(async () => { shot = await snapshotWorkspace(dir); })).toBeLessThan(HOLD_MAX_MS);
    expect(shot.tree).toMatch(/^[0-9a-f]{64}$/);
    expect(shot.tree).toBe(quick.tree);
    expect(shot.files!.size).toBe(FILES + 1);
    const id = createHash('sha1').update('blob 9\0file 123\n').digest('hex');
    expect(shot.files!.get('d3/f123.txt')).toBe(id);
    expect(shot.contents.get(id)?.toString()).toBe('file 123\n');
  }, 60_000);

  it('2. eight at once keep it no longer than one', async () => {
    slow.ms = 1;
    let shots: Array<Awaited<ReturnType<typeof snapshotWorkspace>>> = [];
    expect(await longestHold(async () => { shots = await Promise.all(Array.from({ length: 8 }, () => snapshotWorkspace(dir))); })).toBeLessThan(HOLD_MAX_MS);
    expect(new Set(shots.map(s => s.tree)).size).toBe(1);
    expect(shots[0].tree).not.toBeNull();
  }, 60_000);

  it('4. a file that goes meanwhile counts as deleted', async () => {
    const first = path.join(dir, 'd0', 'f0.txt');
    slow.onRead = (file) => { if (file === first) { slow.onRead = undefined; fs.unlinkSync(path.join(dir, 'd19', 'f19.txt')); } };
    const shot = await snapshotWorkspace(dir);
    expect(shot.tree).not.toBeNull();
    expect(shot.files!.has('d0/f0.txt')).toBe(true);
    expect(shot.files!.has('d19/f19.txt')).toBe(false);
  }, 60_000);
});
