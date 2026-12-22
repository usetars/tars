import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * BAC-929: what Tars writes to disk while its agents work. Measured on the owner's Mac on 18/12 (proc_pid_rusage):
 * about 100 MB every 20 s, 0.31 GB a minute, because every status change of every agent rewrote agents.json whole
 * (4.2 MB, the agents' terminal output in it) and agents.backup.json (4.2 MB), and every message handed to an agent
 * rewrote agent-inbox.json whole (2.1 MB). Spotlight read each one again; the disk went from 43 to 12 GB in 90 minutes.
 *
 * Every way it can fail, written before the code:
 * B1. A status beat of an agent (running, waiting, idle) writes agents.json at once, whole.
 *     So does the minute's sleep pass, whose reason (sleepHeld) carries the time it was last true (the Audit of #996).
 * B2. A terminal chunk is a reason to write agents.json; the output travels in agents.json.
 * B3. The backup is written again at every save, not only when what a restart reads back changes.
 * B4. A save with nothing new writes.
 * B5. The inbox writes its whole file when a message is handed over, typed or read.
 * B6. A change a restart reads back (an agent added, renamed, stopped) waits for the autosave: a crash loses it.
 * B7. A status beat is never written: the autosave leaves it, or the quit (flushAgents) leaves it, or the output.
 * B8. The output is lost at a restart: not read back from its own file, or not moved out of an older agents.json
 *     before the save that leaves it out.
 * B9. A message of the inbox is lost at a crash (its journal not read back), or a line a crash cut stops the load.
 * B10. The bench: thirty agents working for five minutes (a turn every 20 s each, its terminal printing, a message
 *      each a minute) write more than BUDGET_BYTES_PER_MINUTE.
 * The hooks' logs (B11, capped and turned) are __tests__/hooks/hook-log-cap.test.ts.
 */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-bac929-'));
const AGENTS_FILE = path.join(tmp, 'agents.json');
const BACKUP_FILE = path.join(tmp, 'agents.backup.json');
const OUTPUT_DIR = path.join(tmp, 'agent-output');
const INBOX = path.join(tmp, 'private', 'agent-inbox.json');

/** Every byte handed to writeFileSync or appendFileSync under the test's folder, by the file it went to. */
const written = vi.hoisted(() => ({ byKind: new Map<string, number>(), writes: new Map<string, number>() }));

vi.mock('fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs')>();
  const kindOf = (file: string): string => {
    if (file.includes('agents.backup.json')) return 'agents.backup.json';
    if (file.includes('agents.json')) return 'agents.json';
    if (file.includes(`agent-output`)) return 'agent-output/';
    if (file.includes('agent-inbox')) return 'agent-inbox';
    return 'other';
  };
  const count = (file: unknown, data: unknown) => {
    if (typeof file !== 'string' || !file.includes('tars-bac929-')) return;
    const n = typeof data === 'string' ? Buffer.byteLength(data) : (data as { length?: number } | undefined)?.length ?? 0;
    const kind = kindOf(file);
    written.byKind.set(kind, (written.byKind.get(kind) ?? 0) + n);
    written.writes.set(kind, (written.writes.get(kind) ?? 0) + 1);
  };
  const writeFileSync = ((file: unknown, data: unknown, ...rest: unknown[]) => {
    count(file, data);
    return (real.writeFileSync as (...a: unknown[]) => void)(file, data, ...rest);
  }) as typeof real.writeFileSync;
  const appendFileSync = ((file: unknown, data: unknown, ...rest: unknown[]) => {
    count(file, data);
    return (real.appendFileSync as (...a: unknown[]) => void)(file, data, ...rest);
  }) as typeof real.appendFileSync;
  return { ...real, default: { ...real, writeFileSync, appendFileSync }, writeFileSync, appendFileSync };
});

vi.mock('../../../electron/constants', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, DATA_DIR: tmp, AGENTS_FILE };
});

vi.mock('electron', () => ({
  app: { getPath: () => tmp, getAppPath: () => tmp, getVersion: () => '2.1.0' },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: () => undefined, on: () => undefined },
  Notification: class { show() { /* nothing */ } static isSupported() { return false; } },
}));

let manager: typeof import('../../../electron/core/agent-manager');
let inboxModule: typeof import('../../../electron/services/agent-inbox');

const bytes = (kind: string) => written.byKind.get(kind) ?? 0;
const writes = (kind: string) => written.writes.get(kind) ?? 0;
const total = () => [...written.byKind.values()].reduce((a, b) => a + b, 0);
const resetCounts = () => { written.byKind.clear(); written.writes.clear(); };

function agent(id: string, over: Record<string, unknown> = {}) {
  return {
    id, name: `Agent ${id}`, status: 'idle', projectPath: tmp, output: [] as string[],
    lastActivity: '2026-12-18T12:00:00.000Z', provider: 'claude', skills: [], ...over,
  };
}

const fromLead = { kind: 'agent' as const, id: 'lead', name: 'Lead' };

beforeEach(async () => {
  for (const f of fs.readdirSync(tmp)) fs.rmSync(path.join(tmp, f), { recursive: true, force: true });
  vi.resetModules();
  manager = await import('../../../electron/core/agent-manager');
  inboxModule = await import('../../../electron/services/agent-inbox');
  manager.loadAgents();
  resetCounts();
});

afterEach(() => {
  manager.stopAgentAutosave();
  manager.agents.clear();
  vi.useRealTimers();
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('a status beat', () => {
  it('B1, B4. is not written at once, and a save with nothing new writes nothing', () => {
    manager.agents.set('a1', agent('a1') as never);
    manager.saveAgents();
    resetCounts();

    const a1 = manager.agents.get('a1')!;
    a1.status = 'running';
    a1.lastActivity = new Date().toISOString();
    manager.saveAgents();
    a1.status = 'waiting';
    manager.saveAgents();
    a1.status = 'idle';
    a1.lastCleanOutput = 'the answer';
    manager.saveAgents();
    manager.saveAgents();

    expect(writes('agents.json')).toBe(0);
    expect(writes('agents.backup.json')).toBe(0);
  });

  it('B1. nor is the time the sleep pass last held an agent awake, which moves every minute', () => {
    manager.agents.set('a1', agent('a1', { sleepHeld: { why: 'busy', at: '2026-12-18T12:00:00.000Z' } }) as never);
    manager.saveAgents();
    resetCounts();

    manager.agents.get('a1')!.sleepHeld = { why: 'busy', at: '2026-12-18T12:01:00.000Z' };
    manager.saveAgents();

    expect(writes('agents.json')).toBe(0);
    expect(writes('agents.backup.json')).toBe(0);
  });

  it('B7. is on disk at the autosave, without a backup, and at the quit', () => {
    vi.useFakeTimers();
    manager.agents.set('a1', agent('a1') as never);
    manager.saveAgents();
    manager.startAgentAutosave(30_000);
    resetCounts();

    manager.agents.get('a1')!.status = 'running';
    manager.saveAgents();
    vi.advanceTimersByTime(30_000);
    expect(JSON.parse(fs.readFileSync(AGENTS_FILE, 'utf8')).agents[0].status).toBe('running');
    expect(writes('agents.backup.json')).toBe(0);

    manager.agents.get('a1')!.status = 'waiting';
    manager.saveAgents();
    manager.flushAgents();
    expect(JSON.parse(fs.readFileSync(AGENTS_FILE, 'utf8')).agents[0].status).toBe('waiting');
  });
});

describe('a change a restart reads back', () => {
  it('B6, B3. is on disk before the call returns, the previous generation in the backup', () => {
    manager.agents.set('a1', agent('a1') as never);
    manager.saveAgents();
    const first = fs.readFileSync(AGENTS_FILE, 'utf8');

    manager.agents.get('a1')!.name = 'renamed';
    manager.saveAgents();
    expect(JSON.parse(fs.readFileSync(AGENTS_FILE, 'utf8')).agents[0].name).toBe('renamed');
    expect(fs.readFileSync(BACKUP_FILE, 'utf8')).toBe(first);

    const stopped = manager.agents.get('a1')!;
    stopped.status = 'stopped';
    manager.saveAgents();
    expect(JSON.parse(fs.readFileSync(AGENTS_FILE, 'utf8')).agents[0].status).toBe('stopped');

    manager.agents.set('a2', agent('a2', { status: 'running' }) as never);
    manager.saveAgents();
    expect(JSON.parse(fs.readFileSync(AGENTS_FILE, 'utf8')).agents.map((a: { id: string }) => a.id)).toEqual(['a1', 'a2']);
  });
});

describe("an agent's terminal output", () => {
  it('B2. is no reason to write agents.json, and is not in it', () => {
    vi.useFakeTimers();
    manager.agents.set('a1', agent('a1') as never);
    manager.saveAgents();
    manager.startAgentAutosave(30_000);
    resetCounts();

    for (let i = 0; i < 50; i++) manager.appendAgentOutput(manager.agents.get('a1')!, `chunk ${i}\r\n`);
    vi.advanceTimersByTime(30_000);
    expect(writes('agents.json')).toBe(0);

    manager.agents.get('a1')!.name = 'renamed';
    manager.saveAgents();
    expect(JSON.parse(fs.readFileSync(AGENTS_FILE, 'utf8')).agents[0].output).toBeUndefined();
  });

  it('B8. comes back at a restart from its own file, and an older agents.json gives its output up first', async () => {
    fs.writeFileSync(AGENTS_FILE, JSON.stringify({ version: 4, savedAt: 'x', agents: [agent('old', { output: ['kept from before\r\n'] })] }));
    vi.resetModules();
    manager = await import('../../../electron/core/agent-manager');
    manager.loadAgents();
    expect(JSON.parse(fs.readFileSync(path.join(OUTPUT_DIR, 'old.json'), 'utf8'))).toEqual(['kept from before\r\n']);

    manager.appendAgentOutput(manager.agents.get('old')!, 'and after\r\n');
    manager.flushAgents();
    expect(JSON.parse(fs.readFileSync(AGENTS_FILE, 'utf8')).agents[0].output).toBeUndefined();

    vi.resetModules();
    manager = await import('../../../electron/core/agent-manager');
    manager.loadAgents();
    expect(manager.agents.get('old')!.output).toEqual(['kept from before\r\n', 'and after\r\n']);
  });

  it('B8. goes with its agent', () => {
    manager.agents.set('a1', agent('a1') as never);
    manager.agents.set('a2', agent('a2') as never);
    manager.appendAgentOutput(manager.agents.get('a2')!, 'x');
    manager.flushAgents();
    expect(fs.existsSync(path.join(OUTPUT_DIR, 'a2.json'))).toBe(true);
    manager.agents.delete('a2');
    manager.saveAgents();
    expect(fs.existsSync(path.join(OUTPUT_DIR, 'a2.json'))).toBe(false);
  });
});

describe("an agent's inbox", () => {
  it('B5. is not written whole when a message is handed over, typed or read', () => {
    vi.useFakeTimers();
    const inbox = inboxModule.createAgentInbox({ file: INBOX });
    for (let i = 0; i < 40; i++) inbox.add('w', { sender: fromLead, header: 'Message from agent "Lead" ("lead")', text: `m${i} ${'x'.repeat(2000)}` });
    inbox.flush();
    const whole = fs.statSync(INBOX).size;
    resetCounts();

    const id = inbox.add('w', { sender: fromLead, header: 'Message from agent "Lead" ("lead")', text: 'one more' });
    inbox.typed(id, 'sess-1');
    inbox.read('w', 'sess-1');
    // Whatever a delayed write would do, done.
    vi.advanceTimersByTime(5_000);
    expect(bytes('agent-inbox')).toBeGreaterThan(0);
    expect(bytes('agent-inbox')).toBeLessThan(whole / 4);
  });

  it('B9. comes back whole after a crash, a cut last line skipped', () => {
    const a = inboxModule.createAgentInbox({ file: INBOX });
    const id = a.add('w', { sender: fromLead, header: 'h', text: 'kept' });
    a.typed(id, 'sess-1');
    a.read('w', 'sess-1');
    // No flush: the process died. And the last line was cut mid-write.
    fs.appendFileSync(inboxModule.inboxJournalOf(INBOX), '{"add":{"id":"in-cut","to":"w"');

    const b = inboxModule.createAgentInbox({ file: INBOX });
    const [e] = b.list('w');
    expect(b.list('w')).toHaveLength(1);
    expect(e).toMatchObject({ text: 'kept', state: 'typed', typedIntoSession: 'sess-1' });
    expect(e.reads).toHaveLength(1);
    if (process.platform !== 'win32') expect(fs.statSync(INBOX).mode & 0o777).toBe(0o600);
    expect(fs.existsSync(inboxModule.inboxJournalOf(INBOX))).toBe(false);
  });
});

/**
 * B10, the bench. Thirty agents, each with the 40 KB of output a busy agent keeps, working five minutes: a turn every
 * 20 s (running, its terminal printing a 1 KB chunk a second for 10 s, then idle with its answer), each save the hooks
 * make at those moments, and a message a minute to each (handed over, typed, read). What Tars wrote, per minute, by
 * file. The budget is what the fix allows: before it, the same run wrote about a hundred times that.
 */
const AGENTS = 30;
const MINUTES = 5;
const BUDGET_BYTES_PER_MINUTE = 4 * 1024 * 1024;

describe('B10. thirty agents for five minutes', () => {
  it(`write less than ${BUDGET_BYTES_PER_MINUTE / 1024 / 1024} MiB a minute`, () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 11, 18, 14, 0, 0) });
    const inbox = inboxModule.createAgentInbox({ file: INBOX });
    const ids = Array.from({ length: AGENTS }, (_, i) => `bench-${String(i).padStart(2, '0')}`);
    for (const id of ids) {
      const a = agent(id);
      a.output = Array.from({ length: 100 }, (_, c) => `${id} line ${c} ${'.'.repeat(380)}\r\n`);
      manager.agents.set(id, a as never);
    }
    manager.saveAgents();
    manager.startAgentAutosave();
    resetCounts();

    for (let second = 0; second < MINUTES * 60; second++) {
      ids.forEach((id, i) => {
        const a = manager.agents.get(id)!;
        const phase = (second + i) % 20;
        if (phase === 0) {
          a.status = 'running';
          a.lastActivity = new Date().toISOString();
          manager.saveAgents();
        } else if (phase < 10) {
          manager.appendAgentOutput(a, `${id} ${second} ${'#'.repeat(1000)}\r\n`);
          a.lastActivity = new Date().toISOString();
        } else if (phase === 10) {
          a.status = 'idle';
          a.lastCleanOutput = `answer at ${second}: ${'a'.repeat(2000)}`;
          a.lastActivity = new Date().toISOString();
          manager.saveAgents();
        }
        if ((second + i * 2) % 60 === 0) {
          const m = inbox.add(id, { sender: fromLead, header: 'Message from agent "Lead" ("lead")', text: `task ${second} ${'t'.repeat(1000)}` });
          inbox.typed(m, `sess-${id}`);
          inbox.read(id, `sess-${id}`);
        }
      });
      vi.advanceTimersByTime(1000);
    }

    const perMinute = total() / MINUTES;
    const values = {
      agents: AGENTS, minutes: MINUTES, budgetBytesPerMinute: BUDGET_BYTES_PER_MINUTE,
      bytesPerMinute: Math.round(perMinute),
      byFilePerMinute: Object.fromEntries([...written.byKind].map(([k, v]) => [k, Math.round(v / MINUTES)])),
      writesPerMinute: Object.fromEntries([...written.writes].map(([k, v]) => [k, Math.round(v / MINUTES)])),
    };
    console.log(`[BAC-929 bench] ${JSON.stringify(values)}`);
    if (process.env.BAC929_BENCH_OUT) fs.writeFileSync(process.env.BAC929_BENCH_OUT, `${JSON.stringify(values, null, 2)}\n`);
    expect(perMinute).toBeLessThan(BUDGET_BYTES_PER_MINUTE);
  }, 180_000);
});
