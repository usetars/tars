// First: the home's guard, before anything loads electron/constants (throwaway-home.ts).
import '../../setup/throwaway-home';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import { DATA_DIR, PRIVATE_DIR } from '../../../electron/constants';
import { LESSONS_KEY_FILE } from '../../../electron/services/lessons-key';
import { assertThrowaway } from '../../setup/throwaway-dirs';
import { WINDOWS_ONLY, cutInTheMiddle, empty, heldByAnotherProgram, interruptedWrite, onWindows, refuseToRead } from '../../setup/unread-files';

// The system's store alone is a stand-in: no test may reach the account's keychain. Every file here is a real one.
const store = vi.hoisted(() => ({ sealed: 0, unsealed: 0 }));
vi.mock('../../../electron/core/agent-manager', () => ({ agents: new Map() }));
vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => '/tmp' },
  BrowserWindow: { getAllWindows: () => [] },
  safeStorage: {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (s: string) => { store.sealed++; return Buffer.from(`sealed:${Buffer.from(s).toString('base64')}`); },
    decryptStringAsync: async (b: Buffer) => {
      store.unsealed++;
      const t = b.toString();
      if (!t.startsWith('sealed:')) throw new Error('it does not unseal');
      const hex = Buffer.from(t.slice(7), 'base64').toString();
      return { result: hex, shouldReEncrypt: false };
    },
  },
}));

/**
 * The key that signs the lessons, when its file cannot be read (services/lessons-key.ts, lessons-runtime.ts). A new key
 * in its place makes every lesson learned so far unverifiable, for good.
 *
 * Every way it can fail, written before the code (2026-12-26):
 *  L1. The file could not be read: a new key is made and written over it.
 *  L2. It was refused for a moment: the run goes on with no key to its end, although the file reads again.
 *  L3. A file cut in the middle, or emptied, gets a new key written over it.
 *  L4. The temporary file of a write that was stopped is taken for the key, or has a new key made.
 *  L5. A key that was read and did not unseal is asked for again and again: a window of the system's store each time.
 *  L6. An install with no key at all never gets one.
 */

assertThrowaway({ DATA_DIR, PRIVATE_DIR });

const FILE = LESSONS_KEY_FILE();
let giveBack: (() => void) | undefined;

/** A start of Tars: its modules fresh, no key in hand. */
async function start() {
  vi.resetModules();
  const runtime = await import('../../../electron/services/lessons-runtime');
  return { ask: (make: boolean) => runtime.ensureLessonsKey(make, {}), keyed: () => runtime.lessonsStore().keyed() };
}
/** An install that has its key, sealed on the disk: the file's bytes. */
async function withKey(): Promise<Buffer> {
  const first = await start();
  await first.ask(true);
  expect(first.keyed()).toBe(true);
  Object.assign(store, { sealed: 0, unsealed: 0 });
  return fs.readFileSync(FILE);
}

beforeEach(() => {
  fs.rmSync(PRIVATE_DIR, { recursive: true, force: true });
  fs.mkdirSync(PRIVATE_DIR, { recursive: true, mode: 0o700 });
  Object.assign(store, { sealed: 0, unsealed: 0 });
  giveBack = undefined;
  for (const level of ['error', 'warn', 'log'] as const) vi.spyOn(console, level).mockImplementation(() => {});
});
afterEach(() => {
  giveBack?.();
  vi.restoreAllMocks();
});

describe('the key of the lessons', () => {
  it('L1, L2. (a) its rights refused: no new key, not even for a lesson to record; the same key once they are back', async () => {
    const before = await withKey();
    giveBack = refuseToRead(FILE);
    const tars = await start();
    await tars.ask(false);
    await tars.ask(true);
    expect(tars.keyed()).toBe(false);
    expect(store.sealed).toBe(0);
    giveBack();
    giveBack = undefined;
    expect(fs.readFileSync(FILE).equals(before)).toBe(true);
    await tars.ask(false);
    expect(tars.keyed()).toBe(true);
    expect(store).toEqual({ sealed: 0, unsealed: 1 });
  });

  it.each([['b', 'cut in the middle', cutInTheMiddle], ['c', 'of 0 byte', empty]] as const)('L3. (%s) %s: no new key, and the file stays as it is', async (_letter, _how, damage) => {
    await withKey();
    const bytes = damage(FILE);
    const tars = await start();
    await tars.ask(false);
    await tars.ask(true);
    expect(tars.keyed()).toBe(false);
    expect(store.sealed).toBe(0);
    expect(fs.readFileSync(FILE).equals(bytes)).toBe(true);
  });

  it('L4. (d) half a key under the temporary name changes nothing', async () => {
    const before = await withKey();
    interruptedWrite(FILE, 'half of another key');
    const tars = await start();
    await tars.ask(true);
    expect(tars.keyed()).toBe(true);
    expect(store.sealed).toBe(0);
    expect(fs.readFileSync(FILE).equals(before)).toBe(true);
  });

  it('L5. one that was read and does not unseal is asked for once a run', async () => {
    fs.writeFileSync(FILE, Buffer.from('of another app').toString('base64'));
    const tars = await start();
    await tars.ask(false);
    await tars.ask(true);
    expect(tars.keyed()).toBe(false);
    expect(store).toEqual({ sealed: 0, unsealed: 1 });
  });

  it('L6. no file: nothing at the start, a key at the first lesson', async () => {
    const tars = await start();
    await tars.ask(false);
    expect(fs.existsSync(FILE)).toBe(false);
    await tars.ask(true);
    expect(tars.keyed()).toBe(true);
    expect(store.sealed).toBe(1);
  });

  it.runIf(onWindows)(`${WINDOWS_ONLY}L1, L2. (e) held open by another program: no new key, and the same one once it is let go`, async () => {
    const before = await withKey();
    const letGo = await heldByAnotherProgram(FILE);
    const tars = await start();
    try {
      await tars.ask(true);
      expect(tars.keyed()).toBe(false);
      expect(store.sealed).toBe(0);
    } finally {
      await letGo();
    }
    expect(fs.readFileSync(FILE).equals(before)).toBe(true);
    await tars.ask(false);
    expect(tars.keyed()).toBe(true);
  }, 60_000);
});
