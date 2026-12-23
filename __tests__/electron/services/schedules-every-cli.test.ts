import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';

/**
 * A scheduled task handed to an agent, on every CLI (services/api-routes/agent-routes.ts runScheduledTask, under the real
 * services/schedules.ts): the agent's line, the dispatch, the task ledger and the task watch are the real ones; only
 * node-pty is replaced, by a terminal that records what is typed into it, and the CLI by the turn it says it began and
 * the rest it came to. Every way it fails, written before the code (the numbers of the plan):
 *
 * 14. The agent's own line, kept across a restart of Tars, hands the task over again beside the schedule.
 * 15. The agent is at work, and the task is typed into its turn.
 * 17. The agent is started again, or its mode changed, for the task.
 * 19. A CLI that says nothing of its turns is said to have done the task.
 * 20. One CLI is given its task, or followed to its end, and another is not.
 * 31. A task paused while it waited for the agent's turn is typed all the same.
 * 35. One the user takes out of the agent's line stays open, and every later one is skipped.
 * 36. One said never started, held behind a dialog or a draft, goes in later.
 * 37. An agent's own turn that fails is a run said done.
 * 53. The agent is stopped, or begins something else, while Hermes is asked: it is started again, or typed into its turn.
 */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-schedules-cli-'));
vi.mock('node-pty', () => ({ spawn: vi.fn() }));
vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir(), getAppPath: () => process.cwd() },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../../../electron/utils/broadcast', () => ({ broadcastToAllWindows: vi.fn() }));

type Origin = { agentId: string; taskRef?: string; heldAs?: string; sender?: { kind: string }; onWritten?: () => void; onDropped?: () => void };
const typed: Array<{ ptyId: string; data: string; sender?: string }> = [];
const waiting: Origin[] = [];
let writes: 'written' | 'held' | 'refused' = 'written';
vi.mock('../../../electron/core/pty-manager', async (original) => {
  const real = await original<typeof import('../../../electron/core/pty-manager')>();
  const ledger = await import('../../../electron/services/task-ledger');
  return {
    ...real,
    ptyProcesses: new Map(),
    writeProgrammaticInput: vi.fn((pty: { id: string }, data: string, _bp: boolean, origin?: Origin) => {
      if (writes === 'refused') return 'refused';
      if (writes === 'held') { if (origin) waiting.push(origin); return 'held'; }
      typed.push({ ptyId: pty.id, data, sender: origin?.sender?.kind });
      origin?.onWritten?.();
      if (origin) ledger.noteHandOff(origin.agentId, { ...ledger.handOffFrom(origin.sender as never), text: data, ref: origin.taskRef });
      return 'written';
    }),
    withdrawWaiting: vi.fn((_pty: unknown, ref: string) => {
      const taken = waiting.filter((o) => o.taskRef === ref || o.heldAs === ref);
      for (const o of taken) waiting.splice(waiting.indexOf(o), 1);
      return taken.length;
    }),
  };
});
const spawned = vi.hoisted(() => ({ n: 0 }));
vi.mock('../../../electron/core/agent-pty', async (original) => ({
  ...(await original<typeof import('../../../electron/core/agent-pty')>()),
  cliRunningIn: (p: unknown) => !!p,
  spawnAgentPty: vi.fn(() => { spawned.n++; throw new Error('no second terminal'); }),
}));
vi.mock('../../../electron/services/memory-hub', () => ({
  needsPromptInjection: () => false, assembleDigest: async () => '', wrapDigestForPrompt: (d: string) => d,
}));

import { registerAgentRoutes, runScheduledTask } from '../../../electron/services/api-routes/agent-routes';
import { createSchedules, type Schedules } from '../../../electron/services/schedules';
import { agents } from '../../../electron/core/agent-manager';
import { noteEndAsked } from '../../../electron/core/agent-stop';
import { ptyProcesses } from '../../../electron/core/pty-manager';
import { oneTaskQueue } from '../../../electron/core/one-task';
import { noteTurn } from '../../../electron/services/task-ledger';
import { startTaskWatch, stopTaskWatch } from '../../../electron/services/task-watch';
import { emitAgentStatus } from '../../../electron/services/agent-events';
import { getAllProviders } from '../../../electron/providers';
import type { RouteApp, RouteContext } from '../../../electron/services/api-routes/types';
import type { AgentStatus, AppSettings } from '../../../electron/types';

const until = async (what: () => unknown, ms = 5_000) => {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) throw new Error('waited too long');
    await new Promise((r) => setTimeout(r, 20));
  }
};

let schedules: Schedules;
beforeEach(() => {
  typed.length = 0;
  waiting.length = 0;
  writes = 'written';
  spawned.n = 0;
  agents.clear();
  (ptyProcesses as Map<string, unknown>).clear();
  const dir = fs.mkdtempSync(path.join(tmp, 'run-'));
  startTaskWatch(path.join(dir, 'l.jsonl'), path.join(dir, 't.jsonl'), path.join(dir, 'r.jsonl'));
  const add = () => undefined;
  registerAgentRoutes({ routes: [], add, get: add, post: add, put: add, delete: add } as unknown as RouteApp, {
    mainWindow: null, appSettings: {} as AppSettings, getAppSettings: () => ({}) as AppSettings, getTelegramBot: () => null, getSlackApp: () => null,
    slackResponseChannel: null, slackResponseThreadTs: null, handleStatusChangeNotificationCallback: vi.fn(), sendNotificationCallback: vi.fn(),
    initAgentPtyCallback: vi.fn(async () => 'unused'), agentStatusEmitter: new EventEmitter(),
  } as RouteContext);
  schedules = createSchedules({
    file: path.join(dir, 'schedules.json'), now: Date.now, agentName: (id) => agents.get(id)?.name,
    give: runScheduledTask, readHermes: async () => ({ error: 'none' }), changed: () => undefined, closing: () => false, heldUp: () => undefined, tellLead: async () => true,
  });
});
afterEach(async () => {
  agents.clear();
  await until(() => !oneTaskQueue.busyRun('dev') && !oneTaskQueue.queued('dev').length);
  stopTaskWatch();
});

function liveAgent(provider: string): AgentStatus {
  const project = path.join(tmp, 'project');
  fs.mkdirSync(project, { recursive: true });
  (ptyProcesses as Map<string, unknown>).set('pty-dev', { id: 'pty-dev', pid: 4242, write: vi.fn(), onExit: vi.fn(), onData: vi.fn() });
  const agent = {
    id: 'dev', name: 'Dev', status: 'waiting', waitingReason: 'idle', provider, permissionMode: 'normal', projectPath: project, ptyCwd: project,
    skills: [], output: [], lastActivity: new Date().toISOString(), ptyId: 'pty-dev', currentSessionId: 'sid-dev',
    // Grok's turns are heard once one of its hooks has posted.
    ...(provider === 'grok' ? { hooksHeard: true } : {}),
  } as unknown as AgentStatus;
  agents.set('dev', agent);
  return agent;
}
const begins = (agent: AgentStatus, prompt: string) => {
  agent.status = 'running';
  noteTurn(agent, { sessionId: agent.currentSessionId, text: prompt });
  emitAgentStatus(agent.id);
};
const rests = (agent: AgentStatus, status: 'idle' | 'error' = 'idle', error?: string) => {
  agent.status = status;
  if (error) agent.error = error;
  emitAgentStatus(agent.id);
};
const planned = (): string => {
  const made = schedules.create({ name: 'Morning review', text: 'Review what changed.', agentId: 'dev', rule: { kind: 'cron', expr: '0 9 * * *' }, timeZone: 'UTC' });
  if (!made.success) throw new Error(made.error);
  return made.id;
};
const runs = () => schedules.list().schedules[0].runs;

/** Every CLI Tars runs. A new one is here from the day it is registered, and says below whether Tars hears its turns. */
const ALL = getAllProviders().map((p) => p.id);
/** What says nothing of its turns: its task is given, and no more is known. */
const SILENT = ['amp'];

describe('a scheduled task, on every CLI (17, 19, 20)', () => {
  it('there are CLIs to try, the silent one among them', () => {
    expect(ALL.length).toBeGreaterThanOrEqual(23);
    expect(ALL).toEqual(expect.arrayContaining(SILENT));
  });

  it.each(ALL.filter((id) => !SILENT.includes(id)))('%s: typed once into its own terminal, in its own mode, and followed to its end', async (provider) => {
    const agent = liveAgent(provider);
    schedules.runNow(planned());
    await until(() => typed.length === 1);
    expect(typed[0]).toMatchObject({ ptyId: 'pty-dev', sender: 'tars' });
    expect(typed[0].data).toContain('Scheduled task "Morning review", run 1');
    expect(typed[0].data.endsWith('Review what changed.')).toBe(true);
    expect(runs()).toMatchObject([{ n: 1, outcome: 'running' }]);
    begins(agent, typed[0].data);
    await new Promise((r) => setTimeout(r, 30));
    agent.lastCleanOutput = 'Reviewed.';
    rests(agent);
    await until(() => runs()[0].endedAt !== null, 15_000);
    expect(runs()).toMatchObject([{ n: 1, outcome: 'done', taskId: expect.any(String) }]);
    expect(agent.permissionMode).toBe('normal');
    expect([typed.length, spawned.n]).toEqual([1, 0]);
  }, 20_000);

  it.each(SILENT)('%s: typed once, and said given, never done', async (provider) => {
    liveAgent(provider);
    schedules.runNow(planned());
    await until(() => runs()[0].endedAt !== null);
    expect(typed).toHaveLength(1);
    expect(runs()).toMatchObject([{ outcome: 'given', why: 'Dev\'s CLI does not tell Tars when a task ends.' }]);
  });
});

describe('the agent\'s line', () => {
  it('15, 14. waits for the turn in hand, and is not kept for the next start of Tars', async () => {
    const agent = liveAgent('claude');
    begins(agent, 'something the user typed');
    schedules.runNow(planned());
    await until(() => oneTaskQueue.queued('dev').length === 1);
    await new Promise((r) => setTimeout(r, 600));
    expect(typed).toEqual([]);
    expect(runs()).toMatchObject([{ outcome: 'waiting', startedAt: null }]);
    expect(oneTaskQueue.queued('dev')[0].replay, 'an item with none dies with this run (services/agent-queues.ts)').toBeUndefined();
    rests(agent);
    await until(() => typed.length === 1);
  });

  it('31. paused meanwhile, it is not typed, and the line is free again', async () => {
    const agent = liveAgent('claude');
    begins(agent, 'something the user typed');
    const id = planned();
    schedules.runNow(id);
    await until(() => oneTaskQueue.queued('dev').length === 1);
    schedules.pause(id);
    rests(agent);
    await until(() => !oneTaskQueue.queued('dev').length && !oneTaskQueue.busyRun('dev'));
    expect(typed).toEqual([]);
    expect(runs()).toMatchObject([{ outcome: 'not-started' }]);
  });

  it('35. taken out of the line by the user, it is over, and no failure', async () => {
    const agent = liveAgent('claude');
    begins(agent, 'something the user typed');
    schedules.runNow(planned());
    await until(() => oneTaskQueue.queued('dev').length === 1);
    oneTaskQueue.cancel(oneTaskQueue.queued('dev')[0].ref, 'you took it back', 'taken_back');
    await until(() => runs()[0].endedAt !== null);
    expect(runs()).toMatchObject([{ outcome: 'not-started', why: expect.stringContaining('you took it back') }]);
    expect(schedules.list().schedules[0].failures).toBe(0);
    rests(agent);
  });
});

describe('while Hermes is asked (53)', () => {
  const asking = () => {
    let answer: (text: string | null) => void = () => undefined;
    let asked = false;
    const end = runScheduledTask('dev', { title: 'Scheduled', beginning: () => new Promise((r) => { asked = true; answer = r; }) });
    return { end, answer: (t: string) => answer(t), asked: () => asked };
  };

  it('its agent stopped is not started again', async () => {
    const agent = liveAgent('claude');
    const run = asking();
    await until(run.asked);
    noteEndAsked('dev');
    agent.status = 'stopped';
    run.answer('Review.');
    expect(await run.end).toMatchObject({ outcome: 'not-started' });
    expect([typed.length, spawned.n]).toEqual([0, 0]);
  });

  it('its agent at work is not typed into, and it is tried again', async () => {
    const agent = liveAgent('claude');
    const run = asking();
    await until(run.asked);
    begins(agent, 'something the user typed');
    run.answer('Review.');
    expect(await run.end).toMatchObject({ outcome: 'not-yet' });
    expect(typed).toEqual([]);
    rests(agent);
  });
});

describe('what goes wrong', () => {
  it('37. a turn that fails is a run that failed, in its words', async () => {
    const agent = liveAgent('claude');
    schedules.runNow(planned());
    await until(() => typed.length === 1);
    begins(agent, typed[0].data);
    await new Promise((r) => setTimeout(r, 30));
    rests(agent, 'error', 'Not logged in');
    await until(() => runs()[0].endedAt !== null, 15_000);
    expect(runs()).toMatchObject([{ outcome: 'failed', why: expect.stringContaining('Not logged in') }]);
  }, 20_000);

  it('36. a terminal that refuses it: failed, with why', async () => {
    liveAgent('claude');
    writes = 'refused';
    schedules.runNow(planned());
    await until(() => runs()[0].endedAt !== null);
    expect(runs()).toMatchObject([{ outcome: 'failed', why: expect.stringContaining('never started') }]);
  });

  it('36. held in the terminal, then its agent stopped: taken back, never typed later', async () => {
    const agent = liveAgent('claude');
    writes = 'held';
    schedules.runNow(planned());
    await until(() => waiting.length === 1);
    agent.status = 'stopped';
    await until(() => runs()[0].endedAt !== null);
    expect(runs()).toMatchObject([{ outcome: 'failed' }]);
    expect(waiting).toEqual([]);
  });
});
