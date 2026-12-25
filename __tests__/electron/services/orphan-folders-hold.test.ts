import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

/**
 * Settings, System lists the folders no agent owns while the rest of Tars goes on: the look through each folder for a
 * repository and for its last change is shared with the main process, a slice at a time (BAC-1241).
 *
 * How it fails, written before the code:
 * 1. The folders are looked through in one go: everything waits for as long as the disk takes to answer.
 * 2. Shared, the look says something else: a repository below is missed, or the last change is another one.
 * 3. Over-correction: the last look before a folder goes is shared too, and what changes in the folder between that
 *    look and the removal is not seen. That one stays whole, with the removal right behind it.
 * The disk here answers each reading in a millisecond, so the measure does not depend on the machine's.
 */

const slow = vi.hoisted(() => ({ ms: 0 }));
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  const late = <A extends unknown[], R>(read: (...args: A) => R) => (...args: A): R => {
    const end = performance.now() + slow.ms;
    while (performance.now() < end) { /* the disk */ }
    return read(...args);
  };
  const disk = { readdirSync: late(actual.readdirSync as never), lstatSync: late(actual.lstatSync as never) };
  return { ...actual, ...disk, default: { ...actual, ...disk } };
});

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { listOrphanFolders, removeOrphanFolders } from '../../../electron/services/orphan-folders';
import { HOLD_MAX_MS, longestHold } from '../../setup/longest-hold';

let root: string;
let project: string;
const NEWEST = new Date('2026-12-01T10:00:00.000Z');

/** A folder of `dirs` folders with a file in each, all older than NEWEST but one. */
function folder(name: string, dirs: number): string {
  const at = path.join(project, '.worktrees', name);
  for (let i = 0; i < dirs; i++) {
    fs.mkdirSync(path.join(at, `d${i}`), { recursive: true });
    const file = path.join(at, `d${i}`, 'f');
    fs.writeFileSync(file, 'x');
    const when = i === 7 ? NEWEST : new Date('2026-11-01T10:00:00.000Z');
    fs.utimesSync(file, when, when);
  }
  return at;
}

beforeEach(() => {
  slow.ms = 0;
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tars-orphans-hold-')));
  project = path.join(root, 'project');
  fs.mkdirSync(project);
  execFileSync('git', ['init', '-q', project]);
});
afterEach(() => {
  slow.ms = 0;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('the folders no agent owns, on a disk that takes its time', () => {
  it('1 and 2. are listed without keeping the main process, and as they are', async () => {
    const paths = ['a', 'b', 'c'].map(name => folder(name, 300));
    const holder = folder('holds-a-repository', 300);
    fs.mkdirSync(path.join(holder, 'd299', 'deep', '.git'), { recursive: true });
    slow.ms = 1;
    let listing: Awaited<ReturnType<typeof listOrphanFolders>> | undefined;
    expect(await longestHold(async () => { listing = await listOrphanFolders({ projects: [project], owned: [] }); })).toBeLessThan(HOLD_MAX_MS);
    const listed = new Map(listing!.folders.map(f => [f.path, f]));
    for (const at of paths) expect(listed.get(at)?.lastChangedAt).toBe(NEWEST.toISOString());
    expect(listed.has(holder)).toBe(false);
    expect(listed.has(path.join(holder, 'd299'))).toBe(false);
    expect(listed.has(path.join(holder, 'd0'))).toBe(true);
  }, 60_000);

  it('3. nothing runs between the last look at a folder and its removal', async () => {
    const at = folder('gone', 60);
    slow.ms = 1;
    let thereAfterTheLook: boolean | undefined;
    const report = await removeOrphanFolders({
      projects: [project], owned: [], paths: [at],
      processCwds: async () => {
        setImmediate(() => { thereAfterTheLook = fs.existsSync(at); });
        return [];
      },
    });
    expect(report.removed).toBe(1);
    await new Promise(resolve => setImmediate(resolve));
    expect(thereAfterTheLook).toBe(false);
  }, 60_000);
});
