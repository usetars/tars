import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * Every agent's CLI is written in agents.json (3.0.0: no CLI is the main one).
 *
 * An agent saved with no `provider` ran Claude Code, because every reader took a missing one for it. Its CLI is written
 * once, at the first load, and the file as it was is kept beside. How it can fail, written before the code:
 * 1. An agent with no CLI is left without one, or is given another than the one it ran on, Claude Code.
 * 2. An agent that has a CLI is changed, one Tars does not know included.
 * 3. The file as it was is not kept, is kept after the change, or can be read by another account.
 * 4. It is done again at each launch: a copy more every time, or a copy when nothing was missing.
 * 5. The write fails (a full disk, a rename refused): an agent is lost, on the disk or in the window, or the file is
 *    left cut short.
 * 6. The copy cannot be made, and the file is changed all the same. It must be tried again at the next launch.
 * 7. The agents come from the backup, or the file could not be read: something is set aside or written for a file Tars
 *    has not read.
 * 8. A file from before 2.0.4 may hold the end of a key in its kept output, which its first load cleans: a copy made
 *    of it as it was read would keep that end for good. Or its agents run a whole session with no CLI written.
 */

/** What the disk refuses: the copy beside the file, the new file's text, or its rename into place. */
const refused = vi.hoisted(() => ({ what: undefined as 'copy' | 'write' | 'rename' | undefined }));
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  const full = () => Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
  const openSync = ((file: fs.PathLike, ...rest: unknown[]) => {
    if (refused.what === 'copy' && String(file).includes('.before-cli-')) throw full();
    return (actual.openSync as (...a: unknown[]) => number)(file, ...rest);
  }) as typeof fs.openSync;
  const writeFileSync = ((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (refused.what === 'write' && String(file).endsWith('agents.json.tmp')) throw full();
    (actual.writeFileSync as (...a: unknown[]) => void)(file, ...rest);
  }) as typeof fs.writeFileSync;
  const renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
    if (refused.what === 'rename' && String(to).endsWith('agents.json')) throw Object.assign(new Error('EACCES: rename refused'), { code: 'EACCES' });
    actual.renameSync(from, to);
  }) as typeof fs.renameSync;
  const mocked = { ...actual, openSync, writeFileSync, renameSync };
  return { ...mocked, default: mocked };
});

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-agents-cli-'));
const AGENTS_FILE = path.join(tmp, 'agents.json');
const BACKUP_FILE = path.join(tmp, 'agents.backup.json');

vi.mock('../../../electron/constants', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, DATA_DIR: tmp, AGENTS_FILE };
});
vi.mock('electron', () => ({
  app: { getPath: () => tmp, getAppPath: () => tmp, getVersion: () => '3.0.0' },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: () => undefined, on: () => undefined },
}));

let manager: typeof import('../../../electron/core/agent-manager');

const agent = (id: string, provider?: string) => ({
  id, name: `Agent ${id}`, status: 'idle', projectPath: tmp, output: [], lastActivity: '2026-12-22T00:00:00.000Z', createdAt: '2026-12-01T00:00:00.000Z',
  permissionMode: 'auto', skills: [], resumableSessionId: `session-${id}`, ...(provider === undefined ? {} : { provider }),
});
const listOf = (version: number, ...entries: unknown[]) => JSON.stringify({ version, savedAt: '2026-12-22T00:00:00.000Z', agents: entries }, null, 2);
/** Two agents with no CLI written, one on Codex, one on a CLI this Tars does not know. */
const before = listOf(4, agent('a'), agent('b', 'codex'), agent('c'), agent('d', 'a-cli-of-tomorrow'));
const onDisk = () => fs.readFileSync(AGENTS_FILE, 'utf-8');
const providersOnDisk = () => (JSON.parse(onDisk()) as { agents: { id: string; provider?: string }[] }).agents.map(a => [a.id, a.provider]);
const providersNow = () => [...manager.agents.values()].map(a => [a.id, a.provider]);
const copies = () => fs.readdirSync(tmp).filter(name => name.startsWith('agents.json.before-cli-')).sort();
const start = async () => { vi.resetModules(); manager = await import('../../../electron/core/agent-manager'); };
const AFTER = [['a', 'claude'], ['b', 'codex'], ['c', 'claude'], ['d', 'a-cli-of-tomorrow']];

beforeEach(async () => {
  refused.what = undefined;
  for (const f of fs.readdirSync(tmp)) fs.rmSync(path.join(tmp, f), { recursive: true, force: true });
  await start();
});
afterEach(() => { manager.stopAgentAutosave(); });
afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

describe('the agents saved with no CLI', () => {
  it('1, 2, 3. get Claude Code, the others keep theirs, and the file as it was is kept for this account alone', () => {
    fs.writeFileSync(AGENTS_FILE, before);
    manager.loadAgents();
    expect(providersNow()).toEqual(AFTER);
    expect(providersOnDisk()).toEqual(AFTER);
    expect(copies().map(name => fs.readFileSync(path.join(tmp, name), 'utf-8'))).toEqual([before]);
    if (process.platform !== 'win32') expect(fs.statSync(path.join(tmp, copies()[0])).mode & 0o777).toBe(0o600);
    expect([...manager.agents.values()].map(a => a.resumableSessionId), 'their conversations').toEqual(['session-a', 'session-b', 'session-c', 'session-d']);
  });

  it('4. once: the next launch makes no other copy', async () => {
    fs.writeFileSync(AGENTS_FILE, before);
    manager.loadAgents();
    const kept = copies();
    await start();
    manager.loadAgents();
    manager.saveAgents();
    expect(copies()).toEqual(kept);
    expect(providersOnDisk()).toEqual(AFTER);
  });

  it('4. no copy when every agent has its CLI, or when there is no agent', async () => {
    for (const bytes of [listOf(4, agent('a', 'claude'), agent('b', 'codex')), listOf(4)]) {
      fs.writeFileSync(AGENTS_FILE, bytes);
      await start();
      manager.loadAgents();
      expect(copies()).toEqual([]);
      expect(onDisk()).toBe(bytes);
    }
  });
});

describe('a disk that refuses', () => {
  it.each(['write', 'rename'] as const)('5. the %s of the new file: no agent is lost, and the next save writes them', async (what) => {
    fs.writeFileSync(AGENTS_FILE, before);
    refused.what = what;
    manager.loadAgents();
    manager.saveAgents();
    expect(onDisk(), 'the file as it was').toBe(before);
    expect(providersNow(), 'in the window').toEqual(AFTER);

    refused.what = undefined;
    manager.saveAgents();
    expect(providersOnDisk()).toEqual(AFTER);

    await start();
    manager.loadAgents();
    expect(providersNow()).toEqual(AFTER);
    expect(copies(), 'one copy of the same file').toHaveLength(1);
  });

  it('6. the copy: nothing is given to anybody, and the next launch does it', async () => {
    fs.writeFileSync(AGENTS_FILE, before);
    refused.what = 'copy';
    manager.loadAgents();
    expect(onDisk()).toBe(before);
    expect(copies()).toEqual([]);
    expect(manager.agents.size, 'and they are all there').toBe(4);
    expect(manager.agents.get('a')?.provider).toBeUndefined();

    refused.what = undefined;
    await start();
    manager.loadAgents();
    expect(providersOnDisk()).toEqual(AFTER);
    expect(copies()).toHaveLength(1);
  });
});

describe('a file Tars has not read', () => {
  it('7. damaged, with a backup: the backup\'s agents are used, and get their CLI at the launch that reads them back', async () => {
    fs.writeFileSync(AGENTS_FILE, before.slice(0, 200));
    fs.writeFileSync(BACKUP_FILE, before);
    manager.loadAgents();
    expect(copies()).toEqual([]);
    expect(manager.agents.size).toBe(4);
    manager.saveAgents();

    await start();
    manager.loadAgents();
    expect(providersOnDisk()).toEqual(AFTER);
    expect(copies()).toHaveLength(1);
  });

  it('7. damaged, with no backup: nothing is written', () => {
    fs.writeFileSync(AGENTS_FILE, before.slice(0, 200));
    manager.loadAgents();
    expect(onDisk()).toBe(before.slice(0, 200));
    expect(copies()).toEqual([]);
  });

  it.each([
    ['of version 3', (...a: unknown[]) => listOf(3, ...a)],
    ['a bare list, the first shape', (...a: unknown[]) => JSON.stringify(a)],
  ])('8. from before 2.0.4, %s: cleaned first, and the copy is the cleaned file', (_what, shape) => {
    fs.writeFileSync(AGENTS_FILE, shape({ ...agent('a'), output: ['the end of a key'] }, agent('b', 'codex')));
    manager.loadAgents();
    expect(providersOnDisk()).toEqual([['a', 'claude'], ['b', 'codex']]);
    expect(copies()).toHaveLength(1);
    const copy = fs.readFileSync(path.join(tmp, copies()[0]), 'utf-8');
    expect(copy).not.toContain('the end of a key');
    expect((JSON.parse(copy) as { agents: unknown[] }).agents).toHaveLength(2);
  });

  it('8. the cleaned file could not be saved: no copy of the one before, and the next launch does both', async () => {
    const old = listOf(3, agent('a'), agent('b', 'codex'));
    fs.writeFileSync(AGENTS_FILE, old);
    refused.what = 'write';
    manager.loadAgents();
    expect(onDisk()).toBe(old);
    expect(copies()).toEqual([]);

    refused.what = undefined;
    await start();
    manager.loadAgents();
    expect(providersOnDisk()).toEqual([['a', 'claude'], ['b', 'codex']]);
    expect(copies()).toHaveLength(1);
  });
});
