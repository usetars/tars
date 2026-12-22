import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * Tars never writes over an agents.json it could not read (BAC-1089).
 *
 * main.ts saves the agents at every launch, right after it loads them, and again at the quit. A load that failed said
 * it was done, with no agent or only the first ones, so that first save erased the user's agents. How it fails, written
 * before the fix, each on the train as it was (ccdd8517a3):
 * R1. an empty file, no backup: replaced by an empty list;
 * R2. a file cut short in a write: the same;
 * R3. a file that is not JSON, or JSON with no list of agents: the same;
 * R4. a file refused for a moment (EBUSY, EMFILE) or for good (EACCES): readable again by the save, it is replaced;
 * R5. one entry Tars cannot take among good ones: an empty list, or the agents before it alone, replaces them all;
 * R6. a damaged file and a good backup: the backup's agents replace the file, and what only the file held is gone;
 * R7. no agents.json, but a backup with agents: an empty list is written and the backup is never looked at.
 *
 * What the fix must not get wrong:
 * G1. a new install, with neither file, starts empty and saves;
 * G2. an empty list, all agents removed on purpose, is no failure and saves;
 * G3. a good file loads, saves, and nothing is set aside.
 * And while the file is unread:
 * U1. the reason is known, the file to show is the one to put right, never its copy (Try again would fail again on
 *     a copy put right), the copy is 0600, holds the bytes read, is never written over and is made once for the same
 *     bytes, launches included;
 * U2. creating an agent is refused, since it could not be saved;
 * U3. Try again on a file put right loads the agents, does once what the launch does for them, and saves work again;
 *     still damaged, nothing changes;
 * U4. no agents.json and a backup that cannot be read: not a new install, nothing is written over either.
 * U5. the backup used in place of a file that is damaged or gone is said once a start, with the damaged file's copy; an
 *     empty list Tars read is not one it could not read, and is not said;
 * U6. one entry that is no agent is a damaged file (the Audit's M1): the backup is used, and a save never makes that
 *     file the new backup; the log names the entry's place and name, never what it holds; the same entry in both
 *     leaves the list unread;
 * U7. a copy that could not be written whole (a full disk) leaves no piece behind, and the backup is not used, since
 *     the next save would write it over a file kept nowhere;
 * U8. starts that fail leave the backup as it was.
 */

/** Errors the next reads of a file get, by its name. */
const refused = vi.hoisted(() => ({ reads: {} as Record<string, string[]>, copies: false }));
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  const readFileSync = ((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    const code = refused.reads[String(file).split(/[\\/]/).pop()!]?.shift();
    if (code) throw Object.assign(new Error(`${code}: refused, open '${String(file)}'`), { code });
    return (actual.readFileSync as (...a: unknown[]) => unknown)(file, ...rest);
  }) as typeof fs.readFileSync;
  // A full disk, for the copies set aside alone: a piece is written, then the error.
  const writeFileSync = ((file: fs.PathOrFileDescriptor, data: Buffer, ...rest: unknown[]) => {
    const copy = typeof file === 'number' || String(file).includes('.unreadable-');
    const write = actual.writeFileSync as (...a: unknown[]) => void;
    if (!refused.copies || !copy) return write(file, data, ...rest);
    write(file, data.subarray(0, 10), ...rest);
    throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
  }) as typeof fs.writeFileSync;
  return { ...actual, readFileSync, writeFileSync, default: { ...actual, readFileSync, writeFileSync } };
});

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-agents-kept-'));
const AGENTS_FILE = path.join(tmp, 'agents.json');
const BACKUP_FILE = path.join(tmp, 'agents.backup.json');

vi.mock('../../../electron/constants', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, DATA_DIR: tmp, AGENTS_FILE };
});
vi.mock('electron', () => ({
  app: { getPath: () => tmp, getAppPath: () => tmp, getVersion: () => '2.1.2' },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: () => undefined, on: () => undefined },
}));

let manager: typeof import('../../../electron/core/agent-manager');

const agent = (id: string) => ({
  id, name: `Agent ${id}`, status: 'idle', projectPath: tmp, output: [], lastActivity: '2026-12-22T00:00:00.000Z', provider: 'claude', skills: [],
});
const listOf = (...entries: unknown[]) => JSON.stringify({ version: 4, savedAt: '2026-12-22T00:00:00.000Z', agents: entries }, null, 2);
const good = listOf(agent('a'), agent('b'), agent('c'));
const cut = good.slice(0, Math.floor(good.length * 0.7));
const onDisk = () => fs.readFileSync(AGENTS_FILE, 'utf-8');
const ids = () => [...manager.agents.keys()];
const idsOnDisk = () => (JSON.parse(onDisk()) as { agents: { id: string }[] }).agents.map(a => a.id);
const copies = () => fs.readdirSync(tmp).filter(name => name.startsWith('agents.json.unreadable-')).sort();
const start = async () => { vi.resetModules(); manager = await import('../../../electron/core/agent-manager'); };
/** What a run does with the file: the load, the launch's save, a change, the autosave's and the quit's. */
const run = () => {
  manager.loadAgents();
  manager.saveAgents();
  manager.markAgentsDirty();
  manager.flushAgents();
};

beforeEach(async () => {
  refused.reads = {};
  refused.copies = false;
  for (const f of fs.readdirSync(tmp)) fs.rmSync(path.join(tmp, f), { recursive: true, force: true });
  await start();
});
afterEach(() => { manager.stopAgentAutosave(); });
afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

describe('agents.json, byte for byte as it was after a load that failed', () => {
  it.each([
    ['R1. empty', ''],
    ['R2. cut short in a write', cut],
    ['R3. not JSON', 'not json at all'],
    ['R3. JSON with no list of agents', '{"version":4,"agents":{"a":1}}'],
    ['R5. one entry that is null among good ones', listOf(agent('a'), null, agent('b'))],
    // Its id has no text: the load stops there, after it took the first agent.
    ['R5. one entry that stops the load after a good one', listOf(agent('a'), { id: { toString: 1 }, projectPath: path.join(tmp, 'gone') }, agent('b'))],
  ])('%s', (_case, bytes) => {
    fs.writeFileSync(AGENTS_FILE, bytes);
    run();
    expect(onDisk()).toBe(bytes);
    expect(ids(), 'never a part of the agents').toEqual([]);
  });

  it.each(['EBUSY', 'EMFILE', 'EACCES'])('R4. refused once with %s, readable again by the save', (code) => {
    fs.writeFileSync(AGENTS_FILE, good);
    refused.reads = { 'agents.json': [code] };
    run();
    expect(onDisk()).toBe(good);
  });
});

describe('the backup', () => {
  it('R6. its agents are used, and the damaged file is kept as it was, beside', () => {
    fs.writeFileSync(AGENTS_FILE, cut);
    fs.writeFileSync(BACKUP_FILE, listOf(agent('a')));
    run();
    expect(ids()).toEqual(['a']);
    expect(copies().map(name => fs.readFileSync(path.join(tmp, name), 'utf-8'))).toEqual([cut]);
  });

  it('R7. its agents are used when agents.json is gone', () => {
    fs.writeFileSync(BACKUP_FILE, listOf(agent('a'), agent('b')));
    run();
    expect(ids()).toEqual(['a', 'b']);
    expect(idsOnDisk()).toEqual(['a', 'b']);
  });
});

describe('what is no failure', () => {
  it('G1. a new install starts empty, and saves', () => {
    run();
    expect(idsOnDisk()).toEqual([]);
    manager.agents.set('a', agent('a') as never);
    manager.saveAgents();
    expect(idsOnDisk()).toEqual(['a']);
  });

  it('G2. an empty list is no agent, and saves', () => {
    fs.writeFileSync(AGENTS_FILE, listOf());
    run();
    manager.agents.set('a', agent('a') as never);
    manager.saveAgents();
    expect(idsOnDisk()).toEqual(['a']);
    expect(copies()).toEqual([]);
  });

  it('G3. a good file loads and saves, nothing set aside', () => {
    fs.writeFileSync(AGENTS_FILE, good);
    run();
    manager.agents.delete('b');
    manager.saveAgents();
    expect(idsOnDisk()).toEqual(['a', 'c']);
    expect(copies()).toEqual([]);
  });
});

describe('while agents.json is unread', () => {
  it('U1. the reason is known, and one copy is kept of the same bytes, at 0600, never written over', async () => {
    fs.writeFileSync(AGENTS_FILE, cut);
    run();
    const [first] = copies();
    expect(manager.agentsLoadFailure()).toEqual({ reason: 'is damaged', file: AGENTS_FILE });
    if (process.platform !== 'win32') expect(fs.statSync(path.join(tmp, first)).mode & 0o777).toBe(0o600);

    await start();
    run();
    expect(copies(), 'the same bytes at the next launch').toEqual([first]);

    fs.writeFileSync(AGENTS_FILE, 'other bytes');
    await start();
    run();
    expect(copies().map(name => fs.readFileSync(path.join(tmp, name), 'utf-8')).sort()).toEqual([cut, 'other bytes'].sort());
  });

  it('U1. a file that could not be opened has a reason, without its code, and no copy', () => {
    fs.writeFileSync(AGENTS_FILE, good);
    refused.reads = { 'agents.json': ['EACCES'] };
    manager.loadAgents();
    expect(manager.agentsLoadFailure()).toEqual({ reason: 'could not be opened', file: AGENTS_FILE });
    expect(copies()).toEqual([]);
  });

  it('U2. creating an agent is refused, and allowed once they are read', () => {
    fs.writeFileSync(AGENTS_FILE, cut);
    manager.loadAgents();
    expect(manager.agentsRefusal()).toBe('Tars could not read your agents: the file is damaged. No agent can be created until they can be read.');
    fs.writeFileSync(AGENTS_FILE, good);
    manager.retryAgentsLoad();
    expect(manager.agentsRefusal()).toBeNull();
  });

  it('U3. Try again loads a file put right, does the launch\'s step once, and saves work again', () => {
    fs.writeFileSync(AGENTS_FILE, cut);
    run();
    const late = vi.fn();
    manager.onAgentsLoadedLate(late);
    expect(manager.retryAgentsLoad(), 'still damaged').not.toBeNull();
    expect(late).not.toHaveBeenCalled();

    fs.writeFileSync(AGENTS_FILE, good);
    expect(manager.retryAgentsLoad()).toBeNull();
    expect(manager.retryAgentsLoad(), 'nothing left to try').toBeNull();
    expect(late).toHaveBeenCalledTimes(1);
    expect(ids()).toEqual(['a', 'b', 'c']);
    manager.agents.delete('b');
    manager.saveAgents();
    expect(idsOnDisk()).toEqual(['a', 'c']);
  });

  it.each([['refused', listOf(agent('a')), ['EACCES']], ['damaged', cut, []]])('U4. no agents.json and a backup %s: nothing written', (_case, bytes, codes) => {
    fs.writeFileSync(BACKUP_FILE, bytes);
    refused.reads = { 'agents.backup.json': [...codes] };
    run();
    expect(manager.agentsLoadFailure()).not.toBeNull();
    expect(fs.existsSync(AGENTS_FILE)).toBe(false);
    expect(fs.readFileSync(BACKUP_FILE, 'utf-8')).toBe(bytes);
  });

  it('U5. the backup used in place of a damaged file is said once, with the file kept', () => {
    fs.writeFileSync(AGENTS_FILE, cut);
    fs.writeFileSync(BACKUP_FILE, listOf(agent('a')));
    run();
    expect(manager.takeBackupUse()).toEqual({ damaged: path.join(tmp, copies()[0]) });
    expect(manager.takeBackupUse()).toBeNull();
  });

  it('U5. the backup used in place of a file that is gone is said, with no damaged file', () => {
    fs.writeFileSync(BACKUP_FILE, listOf(agent('a')));
    run();
    expect(manager.takeBackupUse()).toEqual({});
  });

  it.each([['a good file', good], ['an empty list', listOf()]])('U5. nothing is said of %s', (_case, bytes) => {
    fs.writeFileSync(AGENTS_FILE, bytes);
    fs.writeFileSync(BACKUP_FILE, listOf(agent('a')));
    run();
    expect(manager.takeBackupUse()).toBeNull();
  });

  it('U6. one entry that is no agent: the backup is used and stays as it was, and the log names the entry', () => {
    const withBad = listOf(agent('a'), { ...agent('b'), name: 'Reviewer', id: { secret: 'never said' } }, agent('c'));
    const backup = listOf(agent('a'), agent('b'));
    fs.writeFileSync(AGENTS_FILE, withBad);
    fs.writeFileSync(BACKUP_FILE, backup);
    const said = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    run();
    const lines = said.mock.calls.map(call => call.map(String).join(' ')).join('\n');
    said.mockRestore();
    expect(ids()).toEqual(['a', 'b']);
    expect(copies().map(name => fs.readFileSync(path.join(tmp, name), 'utf-8'))).toEqual([withBad]);
    expect(fs.readFileSync(BACKUP_FILE, 'utf-8')).toBe(backup);
    expect(lines).toMatch(/entry 2 .*Reviewer/);
    expect(lines).not.toContain('never said');
  });

  it('U6. the same entry in both: the list stays unread, and neither is written', () => {
    const withBad = listOf(agent('a'), null);
    fs.writeFileSync(AGENTS_FILE, withBad);
    fs.writeFileSync(BACKUP_FILE, withBad);
    run();
    expect(manager.agentsLoadFailure()?.reason).toBe('is damaged');
    expect(onDisk()).toBe(withBad);
    expect(fs.readFileSync(BACKUP_FILE, 'utf-8')).toBe(withBad);
  });

  it('U7. no room for the copy: no piece is left, and the backup is not written over the damaged file', () => {
    fs.writeFileSync(AGENTS_FILE, cut);
    fs.writeFileSync(BACKUP_FILE, listOf(agent('a')));
    refused.copies = true;
    run();
    expect(manager.agentsLoadFailure()).toEqual({ reason: 'is damaged', file: AGENTS_FILE });
    expect(onDisk()).toBe(cut);
    expect(copies()).toEqual([]);

    refused.copies = false;
    expect(manager.retryAgentsLoad(), 'room again').toBeNull();
    expect(ids()).toEqual(['a']);
    expect(copies()).toHaveLength(1);
  });

  it('U8. two starts that fail leave the backup as it was', async () => {
    const backup = listOf(agent('a'), agent('b'));
    fs.writeFileSync(AGENTS_FILE, good);
    fs.writeFileSync(BACKUP_FILE, backup);
    for (let n = 0; n < 2; n += 1) {
      await start();
      refused.reads = { 'agents.json': ['EACCES'] };
      run();
      expect(manager.agentsLoadFailure()).not.toBeNull();
    }
    expect(fs.readFileSync(BACKUP_FILE, 'utf-8')).toBe(backup);
    expect(onDisk()).toBe(good);
  });
});
