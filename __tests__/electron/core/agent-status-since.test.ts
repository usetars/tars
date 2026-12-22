import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * AgentStatus.statusSince: when the agent's current status began (#159, the
 * Chat's direction A, "since 09:48" and "4m").
 *
 * How it fails, written before the code (2026-09-24):
 * 1. It is set only where somebody remembered: forty lines assign `status`,
 *    across the hooks, the routes, the bots and the handlers, and a status
 *    changed on a line that forgot says a "since" that belongs to the one
 *    before it.
 * 2. It moves when the status is written again with the same value: a Stop
 *    hook posting `idle` on an idle agent would restart "idle for 4m".
 * 3. It moves with lastActivity, which every repaint of the terminal touches:
 *    that is the field it replaces, for that reason.
 * 4. An agent's object replaced in the map (a create over an old id) starts
 *    its "since" again while its status has not changed.
 * 5. It goes missing where the renderer reads it: the agents:tick roster
 *    names its fields one by one, and a field not named there is not sent.
 * 6. The status itself stops being saved: agents.json must keep it as a plain
 *    field, as every other reader of the file expects.
 * 7. (BAC-920, before its code) Moving between rest states (idle, completed,
 *    waiting on the idle prompt) restarts the sleep clock, because sleepRefusal
 *    reads statusSince and Claude's idle_prompt moves it about 60 s after each
 *    turn. restSince keeps the clock across rest states; only leaving rest
 *    clears it, and waiting(permission) is not rest. statusSince keeps its
 *    window meaning and still moves with every status change.
 * 8. (BAC-920, before its code) An object replaced in the map while at rest
 *    loses the rest clock, or one replaced out of rest keeps it.
 * 9. (BAC-920, before its code) restSince is not on agents:tick, so the
 *    renderer cannot see when the rest began.
 * 10. (BAC-920, before its code) A saved restSince is lost on load, or an old
 *    record without one is not left to count from statusSince.
 * 11. (BAC-920, before its code) A CLI started at its prompt, with no task, inherits the rest of the one before it: an
 *    agent whose CLI ended two hours ago, or one rested yesterday and resumed as Tars opens, is put to sleep within a
 *    minute of its start. Its rest begins with that CLI; an agent at work gets none.
 */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-since-'));
vi.mock('../../../electron/constants', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, DATA_DIR: tmp, AGENTS_FILE: path.join(tmp, 'agents.json') };
});
vi.mock('electron', () => ({
  app: { getPath: () => tmp, getAppPath: () => tmp, getVersion: () => '1.8.0' },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: () => undefined, on: () => undefined },
}));
const pushed = vi.hoisted(() => [] as Array<{ channel: string; payload: unknown }>);
vi.mock('../../../electron/utils/broadcast', () => ({
  broadcastToAllWindows: (channel: string, payload: unknown) => { pushed.push({ channel, payload }); },
}));

type AgentStatus = import('../../../electron/types').AgentStatus;
let manager: typeof import('../../../electron/core/agent-manager');

function agent(id: string, over: Partial<AgentStatus> = {}): AgentStatus {
  return {
    id, name: `Agent ${id}`, status: 'idle', projectPath: tmp, output: [], skills: [],
    lastActivity: new Date().toISOString(), provider: 'claude', ...over,
  } as AgentStatus;
}

beforeEach(async () => {
  vi.useFakeTimers({ now: new Date('2026-09-24T09:00:00.000Z') });
  pushed.length = 0;
  vi.resetModules();
  manager = await import('../../../electron/core/agent-manager');
  manager.agents.clear();
});

afterEach(() => {
  manager.stopAgentAutosave();
  vi.useRealTimers();
});

describe('when an agent status began', () => {
  it('is stamped when the agent joins the fleet, and moves when its status changes, wherever that is written', () => {
    manager.agents.set('a', agent('a'));
    const a = manager.agents.get('a')!;
    expect(a.statusSince).toBe('2026-09-24T09:00:00.000Z');

    vi.setSystemTime(new Date('2026-09-24T09:48:00.000Z'));
    a.status = 'running';

    expect(a.statusSince).toBe('2026-09-24T09:48:00.000Z');
  });

  it('does not move when the same status is written again, nor with lastActivity', () => {
    manager.agents.set('a', agent('a', { status: 'running' }));
    const a = manager.agents.get('a')!;
    const since = a.statusSince;

    vi.setSystemTime(new Date('2026-09-24T09:04:00.000Z'));
    a.status = 'running';
    a.lastActivity = new Date().toISOString();

    expect(a.statusSince).toBe(since);
  });

  it('keeps its time when the object is replaced with the same status, and restarts it with another', () => {
    manager.agents.set('a', agent('a', { status: 'waiting' }));
    const since = manager.agents.get('a')!.statusSince;
    vi.setSystemTime(new Date('2026-09-24T09:10:00.000Z'));

    manager.agents.set('a', agent('a', { status: 'waiting' }));
    expect(manager.agents.get('a')!.statusSince).toBe(since);

    manager.agents.set('a', agent('a', { status: 'error' }));
    expect(manager.agents.get('a')!.statusSince).toBe('2026-09-24T09:10:00.000Z');
  });

  it('saves the status as a plain field, and statusSince beside it', () => {
    manager.loadAgents();
    manager.agents.set('a', agent('a'));
    manager.agents.get('a')!.status = 'running';

    const copy = JSON.parse(JSON.stringify(manager.agents.get('a')));
    expect(copy.status).toBe('running');
    expect(copy.statusSince).toBe('2026-09-24T09:00:00.000Z');
    expect({ ...manager.agents.get('a')! }.status).toBe('running');
  });

  it('reaches the renderer on agents:tick', async () => {
    manager.agents.set('a', agent('a'));
    vi.setSystemTime(new Date('2026-09-24T09:30:00.000Z'));
    manager.agents.get('a')!.status = 'waiting';
    const { scheduleTick } = await import('../../../electron/utils/agents-tick');

    scheduleTick();
    await vi.advanceTimersByTimeAsync(600);

    const tick = pushed.filter(p => p.channel === 'agents:tick').at(-1)!.payload as Array<{ id: string; statusSince?: string }>;
    expect(tick.find(t => t.id === 'a')?.statusSince).toBe('2026-09-24T09:30:00.000Z');
  });
});

describe('when the rest began (BAC-920)', () => {
  it('7. keeps one rest clock across idle, waiting(idle) and completed, while statusSince moves with each status', () => {
    manager.agents.set('a', agent('a'));
    const a = manager.agents.get('a')!;
    expect(a.statusSince).toBe('2026-09-24T09:00:00.000Z');
    // A record with no restSince counts from statusSince.
    expect(a.restSince).toBeUndefined();

    // Claude's idle prompt arrives as waiting(idle), about 60 s after each turn.
    vi.setSystemTime(new Date('2026-09-24T09:10:00.000Z'));
    a.status = 'waiting';
    a.waitingReason = 'idle';
    expect(a.statusSince).toBe('2026-09-24T09:10:00.000Z');
    expect(a.restSince).toBe('2026-09-24T09:00:00.000Z');

    vi.setSystemTime(new Date('2026-09-24T09:20:00.000Z'));
    a.status = 'completed';
    a.waitingReason = undefined;
    expect(a.statusSince).toBe('2026-09-24T09:20:00.000Z');
    expect(a.restSince).toBe('2026-09-24T09:00:00.000Z');

    vi.setSystemTime(new Date('2026-09-24T09:30:00.000Z'));
    a.status = 'idle';
    expect(a.statusSince).toBe('2026-09-24T09:30:00.000Z');
    expect(a.restSince).toBe('2026-09-24T09:00:00.000Z');
  });

  it('7. clears restSince on leaving rest, and stamps a new one when rest begins again', () => {
    manager.agents.set('a', agent('a'));
    const a = manager.agents.get('a')!;
    vi.setSystemTime(new Date('2026-09-24T09:05:00.000Z'));
    a.status = 'waiting';
    a.waitingReason = 'idle';
    expect(a.restSince).toBe('2026-09-24T09:00:00.000Z');

    vi.setSystemTime(new Date('2026-09-24T09:10:00.000Z'));
    a.status = 'running';
    a.waitingReason = undefined;
    expect(a.restSince).toBeUndefined();

    vi.setSystemTime(new Date('2026-09-24T09:40:00.000Z'));
    a.status = 'idle';
    expect(a.restSince).toBe('2026-09-24T09:40:00.000Z');
  });

  it('7. does not treat waiting(permission) as rest, nor move statusSince when only the reason changes', () => {
    manager.agents.set('a', agent('a'));
    const a = manager.agents.get('a')!;
    vi.setSystemTime(new Date('2026-09-24T09:10:00.000Z'));
    a.status = 'waiting';
    a.waitingReason = 'permission';
    expect(a.statusSince).toBe('2026-09-24T09:10:00.000Z');
    expect(a.restSince).toBeUndefined();

    // The dialog gives way to the idle prompt while the status stays waiting.
    vi.setSystemTime(new Date('2026-09-24T09:20:00.000Z'));
    a.waitingReason = 'idle';
    expect(a.statusSince).toBe('2026-09-24T09:10:00.000Z');
    expect(a.restSince).toBe('2026-09-24T09:20:00.000Z');

    // A permission dialog takes it out of rest again.
    vi.setSystemTime(new Date('2026-09-24T09:30:00.000Z'));
    a.waitingReason = 'permission';
    expect(a.statusSince).toBe('2026-09-24T09:10:00.000Z');
    expect(a.restSince).toBeUndefined();
  });

  it('8. keeps restSince when the object is replaced at rest, clears it out of rest, and stamps it on re-entry', () => {
    manager.agents.set('a', agent('a'));
    const a = manager.agents.get('a')!;
    vi.setSystemTime(new Date('2026-09-24T09:10:00.000Z'));
    a.status = 'waiting';
    a.waitingReason = 'idle';
    expect(a.restSince).toBe('2026-09-24T09:00:00.000Z');

    vi.setSystemTime(new Date('2026-09-24T09:20:00.000Z'));
    manager.agents.set('a', agent('a', { status: 'completed' }));
    expect(manager.agents.get('a')!.statusSince).toBe('2026-09-24T09:20:00.000Z');
    expect(manager.agents.get('a')!.restSince).toBe('2026-09-24T09:00:00.000Z');

    vi.setSystemTime(new Date('2026-09-24T09:30:00.000Z'));
    manager.agents.set('a', agent('a', { status: 'running' }));
    expect(manager.agents.get('a')!.restSince).toBeUndefined();

    vi.setSystemTime(new Date('2026-09-24T09:40:00.000Z'));
    manager.agents.set('a', agent('a', { status: 'idle' }));
    expect(manager.agents.get('a')!.restSince).toBe('2026-09-24T09:40:00.000Z');
  });

  it('8. carries the old statusSince as restSince when a rest record had none', () => {
    manager.agents.set('a', agent('a', { status: 'idle' }));
    expect(manager.agents.get('a')!.restSince).toBeUndefined();

    vi.setSystemTime(new Date('2026-09-24T09:10:00.000Z'));
    manager.agents.set('a', agent('a', { status: 'completed' }));
    expect(manager.agents.get('a')!.restSince).toBe('2026-09-24T09:00:00.000Z');
  });

  it('9. reaches the renderer on agents:tick with restSince', async () => {
    manager.agents.set('a', agent('a'));
    vi.setSystemTime(new Date('2026-09-24T09:10:00.000Z'));
    const a = manager.agents.get('a')!;
    a.status = 'waiting';
    a.waitingReason = 'idle';
    const { scheduleTick } = await import('../../../electron/utils/agents-tick');

    scheduleTick();
    await vi.advanceTimersByTimeAsync(600);

    const tick = pushed.filter(p => p.channel === 'agents:tick').at(-1)!.payload as Array<{ id: string; restSince?: string }>;
    expect(tick.find(t => t.id === 'a')?.restSince).toBe('2026-09-24T09:00:00.000Z');
  });

  it('11. begins with the CLI started at its prompt, not with the rest of the one before it', async () => {
    const terminal = { write: () => undefined, onData: () => ({ dispose: () => undefined }), pid: 1 } as unknown as import('node-pty').IPty;
    const start = { platform: 'posix', shell: '/bin/bash', args: [], typedLine: 'gemini', cwd: tmp, env: {} } as unknown as import('../../../electron/platform').Launch;
    const launch = (a: AgentStatus) => manager.launchIntoTerminal(a, terminal, start, { ptyProcesses: new Map(), initAgentPty: async () => 'x' });
    // Its CLI ended at 09:00; one read back from the file rested since the day before; one is at work.
    manager.agents.set('ended', agent('ended', { provider: 'gemini', status: 'completed' }));
    manager.agents.set('loaded', agent('loaded', { provider: 'gemini', restSince: '2026-09-23T08:00:00.000Z' }));
    manager.agents.set('working', agent('working', { provider: 'gemini', status: 'running' }));

    vi.setSystemTime(new Date('2026-09-24T11:00:00.000Z'));
    const ended = manager.agents.get('ended')!;
    ended.status = 'idle';
    for (const id of ['ended', 'loaded', 'working']) await launch(manager.agents.get(id)!);

    expect(ended.restSince).toBe('2026-09-24T11:00:00.000Z');
    expect(manager.agents.get('loaded')!.restSince).toBe('2026-09-24T11:00:00.000Z');
    expect(manager.agents.get('working')!.restSince).toBeUndefined();
  });
});
