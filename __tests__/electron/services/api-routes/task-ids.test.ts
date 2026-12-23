/**
 * A task's two ids lead to the same task (BAC-1109), through the real routes: the short one Tars types in the agent's
 * terminal and gives with a task that waits (`t-` and 8 hex characters), and the ledger's own. GET /api/tasks/:id is
 * what task_status and get_agent_output read; POST /api/tasks/:id/cancel and /move are task_cancel and task_move.
 *
 * The queue and the ledger are the real ones. A restart of Tars is a ledger opened again on its file, with a queue that
 * never heard of the task.
 *
 * How it fails, written before the code:
 * 1. the short id of a task that started is not found once the queue no longer remembers it, while its long id is;
 * 2. an id no task has is answered with another task, or as anything but unknown;
 * 3. a short id two tasks have is answered with one of them, chosen for the caller, instead of being refused with both
 *    long ids; or the refusal names a task the caller may not read;
 * 4. a task still waiting in its agent's queue is not found by its short id, or an older task of the ledger is given,
 *    cancelled or moved in its place;
 * 5. a task that ended before Tars restarted is not found by its short id, or comes without its answer;
 * 6. another project's task is read, cancelled or moved by either id, or its answer differs from an unknown id's;
 * 7. cancelling a task that started, by either id, says no such task to whoever asked for it; or, once it ended, says to
 *    stop the agent, which works on something else by then;
 * 8. the call with no agent behind it (the shared token) learns of a task by either id;
 * 9. a task waiting in its agent's queue is answered as an id no task has to a caller who may not read it (a same-project
 *    peer, another project's agent, the shared token), or the project's orchestrator loses its move and cancel-with-a-reason
 *    rights on it;
 * 10. a short id two tasks the caller may read have, one of them in the queue, is answered with one of them instead of
 *     being refused with both long ids;
 * 11. cancelling a task that started by its long id reaches and cancels a legacy request that has the same short id.
 * 12. a legacy request on a worker is answered only to those who may read it, and the task the id resolved to decides:
 *     unknown to another project, already_started or already_ended to its asker and its agent, and no request sharing
 *     its short id is acted on in its place.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';

vi.mock('node-pty', () => ({ spawn: vi.fn() }));
vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir(), getAppPath: () => process.cwd() }, BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../../../../electron/utils/broadcast', () => ({ broadcastToAllWindows: vi.fn() }));

import { registerAgentRoutes } from '../../../../electron/services/api-routes/agent-routes';
import { registerTaskRoutes } from '../../../../electron/services/api-routes/task-routes';
import { agents } from '../../../../electron/core/agent-manager';
import { oneTaskQueue } from '../../../../electron/core/one-task';
import { enqueueRequest, requestDelivered } from '../../../../electron/core/task-requests';
import { createTaskLedger, setLiveTaskLedger, type TaskLedger } from '../../../../electron/services/task-ledger';
import type { RouteApp, RouteContext, RouteRequest } from '../../../../electron/services/api-routes/types';
import type { AgentStatus, AppSettings } from '../../../../electron/types';

let dir: string;
let ledger: TaskLedger;
let routes: RouteApp;
/** A short id no other test uses: the queue is the module's own, and remembers. */
let refs = 0;
const newRef = () => `t-${(0xa0000000 + ++refs).toString(16)}`;

const openLedger = () => createTaskLedger({ file: path.join(dir, 'l.jsonl'), textFile: path.join(dir, 't.jsonl'), resultFile: path.join(dir, 'r.jsonl') });
/** Tars quits and starts again: what the ledger wrote is all it knows of the tasks that ran. */
function restart(): void {
  ledger = openLedger();
  setLiveTaskLedger(ledger);
}

const member = (id: string, role: string, projectPath: string) => {
  const agent = { id, name: id, role, status: 'idle', provider: 'claude', projectPath, skills: [], output: [], lastActivity: '' } as unknown as AgentStatus;
  agents.set(id, agent);
  return agent;
};

/** `asker`'s task, typed into `worker` with its short id, whose turn has begun; `ended`: with that answer. Its long id. */
function started(worker: string, asker: string, ref: string, ended?: string): string {
  const agent = agents.get(worker)!;
  ledger.handedOff(worker, { source: 'agent', requesterAgentId: asker, text: 'review the notes', ref });
  const id = ledger.turnStarted({ ...agent, status: 'running' }, { sessionId: `s-${ref}`, text: `Message from agent "${asker}" ("${asker}"), task ${ref}: review the notes` })!;
  if (ended !== undefined) {
    ledger.stateChanged({ ...agent, status: 'idle' });
    ledger.terminalEnded(id, { result: ended, stopReason: 'end_turn' });
  }
  return id;
}

/** The legacy request a real dispatch records on the worker (core/task-requests.ts), queued or delivered. */
function legacy(worker: string, asker: string, ref: string, delivered = false): void {
  const agent = agents.get(worker)!;
  enqueueRequest(agent, asker, { ref, title: 'review the notes' });
  if (delivered) requestDelivered(agent, ref);
}

type Reply = { status: number; data: Record<string, unknown> };
async function call(method: string, pathname: string, caller: string | undefined, body: Record<string, unknown> = {}, internal = false): Promise<Reply> {
  const route = routes.routes.find((r) => r.method === method && (typeof r.pattern === 'string' ? r.pattern === pathname : r.pattern.test(pathname)))!;
  const m = typeof route.pattern === 'string' ? null : pathname.match(route.pattern);
  let got: Reply | undefined;
  await route.handler({
    method, pathname, url: new URL(`http://127.0.0.1${pathname}`), body, raw: { headers: {}, on: () => {} }, res: {},
    params: m?.[1] ? { id: m[1] } : {}, callerAgentId: caller, ...(internal ? { internal: true } : {}),
  } as unknown as RouteRequest, (data, status = 200) => { got ??= { status, data: data as Record<string, unknown> }; }, {} as RouteContext);
  return got!;
}
const read = (id: string, caller: string | undefined, internal = false) => call('GET', `/api/tasks/${id}`, caller, {}, internal);
const cancel = (id: string, caller: string | undefined, reason?: string) => call('POST', `/api/tasks/${id}/cancel`, caller, reason ? { reason } : {});
const move = (id: string, caller: string | undefined) => call('POST', `/api/tasks/${id}/move`, caller);
/** An answer with the id it was asked by taken out, to compare two. */
const but = (reply: Reply, id: string) => JSON.stringify(reply).replaceAll(id, '<id>');

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-task-ids-'));
  agents.clear();
  member('lead', 'orchestrator', '/p/one');
  member('dev', 'worker', '/p/one');
  member('peer', 'worker', '/p/one');
  member('lead2', 'orchestrator', '/p/two');
  member('dev2', 'worker', '/p/two');
  restart();
  routes = {
    routes: [],
    add(method, pattern, handler) { this.routes.push({ method, pattern, handler }); },
    get(pattern, handler) { this.add('GET', pattern, handler); },
    post(pattern, handler) { this.add('POST', pattern, handler); },
    put(pattern, handler) { this.add('PUT', pattern, handler); },
    delete(pattern, handler) { this.add('DELETE', pattern, handler); },
  };
  const settings = {} as AppSettings;
  registerAgentRoutes(routes, {
    mainWindow: null, appSettings: settings, getAppSettings: () => settings, getSlackApp: () => null, slackResponseChannel: null, slackResponseThreadTs: null,
    handleStatusChangeNotificationCallback: vi.fn(), sendNotificationCallback: vi.fn(), initAgentPtyCallback: vi.fn(async () => 'unused'), agentStatusEmitter: new EventEmitter(),
  } as unknown as RouteContext);
  registerTaskRoutes(routes);
});

afterEach(() => {
  for (const id of agents.keys()) for (const t of oneTaskQueue.queued(id)) oneTaskQueue.cancel(t.ref);
  setLiveTaskLedger(null);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('the short id Tars typed', () => {
  it('1. finds the task that started, as its long id does', async () => {
    const ref = newRef();
    const id = started('dev', 'lead', ref);
    const byShort = await read(ref, 'lead');
    expect(byShort).toMatchObject({ status: 200, data: { task: { id, agentId: 'dev', outcome: 'running' } } });
    expect(byShort).toEqual(await read(id, 'lead'));
    // The agent that runs it, and Tars, read it by the same id.
    expect((await read(ref, 'dev')).data.task).toMatchObject({ id });
    expect((await read(ref, undefined, true)).data.task).toMatchObject({ id });
  });

  it('5. finds the task that ended before Tars restarted, with its answer', async () => {
    const ref = newRef();
    const id = started('dev', 'lead', ref, 'THE REPORT');
    restart();
    const byShort = await read(ref, 'lead');
    expect(byShort).toMatchObject({ status: 200, data: { task: { id, outcome: 'completed', result: 'THE REPORT' } } });
    expect(byShort).toEqual(await read(id, 'lead'));
  });

  it('2. that no task has is unknown, and nothing is given in its place', async () => {
    started('dev', 'lead', newRef(), 'another report');
    const reply = await read(newRef(), 'lead');
    expect(reply.status).toBe(404);
    expect(reply.data.task).toBeUndefined();
    expect(String(reply.data.error)).toMatch(/^No such task\./);
  });
});

describe('a short id two tasks have', () => {
  it('3. is refused with both long ids, and each of them is found by its own', async () => {
    const ref = newRef();
    const [one, two] = [started('dev', 'lead', ref, 'one'), started('peer', 'lead', ref, 'two')];
    for (const reply of [await read(ref, 'lead'), await cancel(ref, 'lead'), await move(ref, 'lead')]) {
      expect(reply.status).toBe(409);
      expect(String(reply.data.error)).toContain(one);
      expect(String(reply.data.error)).toContain(two);
    }
    expect((await read(one, 'lead')).data.task).toMatchObject({ id: one, result: 'one' });
    expect((await read(two, 'lead')).data.task).toMatchObject({ id: two, result: 'two' });
  });

  it('3. is the one the caller may read when the other is another project\'s, which is not named', async () => {
    const ref = newRef();
    const [mine, theirs] = [started('dev', 'lead', ref, 'mine'), started('dev2', 'lead2', ref, 'theirs')];
    const reply = await read(ref, 'lead');
    expect(reply.data.task).toMatchObject({ id: mine, result: 'mine' });
    expect(JSON.stringify(reply)).not.toContain(theirs);
    expect((await read(ref, 'lead2')).data.task).toMatchObject({ id: theirs, result: 'theirs' });
  });

  it('3. is refused with both long ids when one of them started from the queue', async () => {
    const ref = newRef();
    const [one, two] = [started('dev', 'lead', ref, 'one'), started('peer', 'lead', ref, 'two')];
    oneTaskQueue.enqueue('dev', { title: 'again', requesterId: 'lead' }, 1, ref);
    expect(oneTaskQueue.takeTurn('dev', ref, undefined, 2)).toBe(true);
    oneTaskQueue.runNamed('dev', one);
    try {
      for (const reply of [await read(ref, 'lead'), await cancel(ref, 'lead'), await move(ref, 'lead')]) {
        expect(reply.status).toBe(409);
        expect(String(reply.data.error)).toContain(one);
        expect(String(reply.data.error)).toContain(two);
      }
    } finally {
      oneTaskQueue.runEnded('dev');
    }
  });

  it('3. is refused with both long ids when two tasks of the ledger share it and one more waits in a queue', async () => {
    const ref = newRef();
    const [one, two] = [started('dev', 'lead', ref, 'one'), started('peer', 'lead', ref, 'two')];
    oneTaskQueue.enqueue('dev', { title: 'waiting', requesterId: 'lead' }, 1, ref);
    for (const reply of [await read(ref, 'lead'), await cancel(ref, 'lead'), await move(ref, 'lead')]) {
      expect(reply.status).toBe(409);
      expect(String(reply.data.error)).toContain(one);
      expect(String(reply.data.error)).toContain(two);
    }
  });

  it('3. acts on the task the short id resolved to, never on a legacy request that shares it', async () => {
    const ref = newRef();
    started('dev', 'lead', ref, 'an older task');
    legacy('peer', 'lead', ref);
    expect(await cancel(ref, 'lead', 'it is no longer needed')).toMatchObject({ status: 409, data: { error: 'already_ended' } });
    expect(agents.get('peer')!.taskQueue).toEqual([expect.objectContaining({ ref, requesterAgentId: 'lead', state: 'queued' })]);
  });
});

describe('a task still waiting in its agent\'s queue', () => {
  it('4. is read, moved and cancelled by its short id, before any older task of the ledger with the same one', async () => {
    const [first, second] = [newRef(), newRef()];
    started('dev', 'lead', second, 'an older task');
    oneTaskQueue.enqueue('dev', { title: 'first', requesterId: 'lead' }, 1, first);
    oneTaskQueue.enqueue('dev', { title: 'second', requesterId: 'lead' }, 2, second);
    expect(await read(second, 'lead')).toMatchObject({ status: 200, data: { task: { id: second, outcome: 'queued' } } });
    expect(await move(second, 'lead')).toMatchObject({ status: 200, data: { moved: second } });
    expect(oneTaskQueue.queued('dev').map((t) => t.ref)).toEqual([second, first]);
    expect(await cancel(second, 'lead')).toMatchObject({ status: 200, data: { cancelled: second, queuedRun: true } });
    expect(oneTaskQueue.queued('dev').map((t) => t.ref)).toEqual([first]);
  });

  it('4. is not cancelled or moved by the long id of an older task that had the same short one', async () => {
    const ref = newRef();
    const older = started('dev', 'lead', ref, 'an older task');
    oneTaskQueue.enqueue('dev', { title: 'waiting', requesterId: 'lead' }, 1, ref);
    expect((await cancel(older, 'lead')).status).toBe(409);
    expect((await move(older, 'lead')).status).toBe(404);
    expect(oneTaskQueue.queued('dev').map((t) => t.ref)).toEqual([ref]);
  });

  it('9. is answered as an id no task has to a caller who may not read it', async () => {
    const ref = newRef();
    oneTaskQueue.enqueue('dev', { title: 'waiting', requesterId: 'lead' }, 1, ref);
    const unknownRef = newRef();
    for (const ask of [read, cancel, move]) {
      for (const caller of ['peer', 'dev2', 'lead2', undefined]) {
        const theirs = await ask(ref, caller);
        const unknown = await ask(unknownRef, caller);
        expect(theirs.status, `${ask.name} by ${caller}`).toBe(unknown.status);
        expect(but(theirs, ref), `${ask.name} by ${caller}`).toBe(but(unknown, unknownRef));
      }
    }
  });

  it('9. keeps the project\'s orchestrator\'s move and cancel-with-a-reason rights', async () => {
    const ref = newRef();
    oneTaskQueue.enqueue('dev', { title: 'waiting', requesterId: 'peer' }, 1, ref);
    expect(await cancel(ref, 'lead')).toMatchObject({ status: 400, data: { error: 'reason_required' } });
    expect(await cancel(ref, 'lead', 'no longer needed')).toMatchObject({ status: 200, data: { cancelled: ref, queuedRun: true } });
    const [first, second] = [newRef(), newRef()];
    oneTaskQueue.enqueue('dev', { title: 'first', requesterId: 'peer' }, 2, first);
    oneTaskQueue.enqueue('dev', { title: 'second', requesterId: 'peer' }, 3, second);
    expect(await move(second, 'lead')).toMatchObject({ status: 200, data: { moved: second } });
    expect(oneTaskQueue.queued('dev').map((t) => t.ref)).toEqual([second, first]);
  });
});

describe('another project\'s task', () => {
  it('6. is answered by either id as an id no task has, whatever is asked of it', async () => {
    const ref = newRef();
    const id = started('dev2', 'lead2', ref, 'THEIR REPORT');
    const [noRef, noId] = [newRef(), '00000000-0000-4000-8000-000000000000'];
    for (const ask of [read, cancel, move]) {
      for (const caller of ['lead', 'dev']) {
        for (const [theirs, unknown] of [[ref, noRef], [id, noId]]) {
          const reply = await ask(theirs, caller);
          expect(reply.status, `${ask.name} by ${caller}`).toBe(404);
          expect(but(reply, theirs), `${ask.name} by ${caller}`).toBe(but(await ask(unknown, caller), unknown));
        }
      }
    }
  });

  it('6. nor is one of the same project another worker asked for, or ran', async () => {
    const ref = newRef();
    const id = started('dev', 'lead', ref, 'THE REPORT');
    for (const theirs of [ref, id]) {
      expect((await read(theirs, 'peer')).status).toBe(404);
      expect(await cancel(theirs, 'peer')).toMatchObject({ status: 404, data: { error: 'not_found' } });
    }
  });

  it('6. keeps a legacy request of another project\'s task unknown to those who may not read it', async () => {
    const waiting = newRef(), running = newRef();
    oneTaskQueue.enqueue('dev2', { title: 'waiting', requesterId: 'lead2' }, 1, waiting);
    legacy('dev2', 'lead2', waiting);
    const id = started('dev2', 'lead2', running, 'THEIR REPORT');
    legacy('dev2', 'lead2', running, true);
    const unknownRef = newRef();
    for (const theirs of [waiting, running, id]) {
      for (const caller of ['lead', 'dev', 'peer', undefined]) {
        const reply = await cancel(theirs, caller);
        const unknown = await cancel(unknownRef, caller);
        expect(unknown.status, `unknown by ${caller}`).toBe(404);
        expect(reply.status, `${theirs} by ${caller}`).toBe(404);
        expect(but(reply, theirs), `${theirs} by ${caller}`).toBe(but(unknown, unknownRef));
      }
    }
  });

  it('8. a call with no agent behind it learns of no task', async () => {
    const ref = newRef();
    const id = started('dev', 'lead', ref, 'THE REPORT');
    for (const known of [ref, id]) {
      expect((await read(known, undefined)).status).toBe(403);
      expect(await cancel(known, undefined)).toMatchObject({ status: 404, data: { error: 'not_found' } });
      expect(await move(known, undefined)).toMatchObject({ status: 404, data: { error: 'not_found' } });
    }
  });
});

describe('cancelling a task that started', () => {
  it('7. says it started, by either id, to its asker and to its agent', async () => {
    const ref = newRef();
    const id = started('dev', 'lead', ref);
    for (const known of [ref, id]) for (const caller of ['lead', 'dev']) {
      expect(await cancel(known, caller), `${known} by ${caller}`).toMatchObject({ status: 409, data: { error: 'already_started' } });
    }
  });

  it('7. with a legacy request delivered, says it started to its asker and its agent', async () => {
    const ref = newRef();
    const id = started('dev', 'lead', ref);
    oneTaskQueue.enqueue('dev', { title: 'review the notes', requesterId: 'lead' }, 1, ref);
    expect(oneTaskQueue.takeTurn('dev', ref, undefined, 2)).toBe(true);
    oneTaskQueue.runNamed('dev', id);
    legacy('dev', 'lead', ref, true);
    try {
      for (const known of [ref, id]) for (const caller of ['lead', 'dev']) {
        expect(await cancel(known, caller), `${known} by ${caller}`).toMatchObject({ status: 409, data: { error: 'already_started' } });
      }
    } finally {
      oneTaskQueue.runEnded('dev');
    }
  });

  it('7. with a legacy request delivered, says it ended once it has', async () => {
    const ref = newRef();
    const id = started('dev', 'lead', ref, 'THE REPORT');
    legacy('dev', 'lead', ref, true);
    for (const known of [ref, id]) for (const caller of ['lead', 'dev']) {
      expect(await cancel(known, caller), `${known} by ${caller}`).toMatchObject({ status: 409, data: { error: 'already_ended' } });
    }
  });

  it('7. says it ended once it has, after a restart too, and never to stop the agent', async () => {
    const ref = newRef();
    const id = started('dev', 'lead', ref, 'THE REPORT');
    for (const again of [false, true]) {
      if (again) restart();
      for (const known of [ref, id]) {
        const reply = await cancel(known, 'lead');
        expect(reply).toMatchObject({ status: 409, data: { error: 'already_ended' } });
        expect(String(reply.data.reason)).not.toMatch(/stop/i);
      }
    }
  });

  it('11. by its long id leaves a legacy request that has the same short id alone', async () => {
    const ref = newRef();
    const id = started('dev', 'lead', ref);
    const dev = agents.get('dev')!;
    dev.taskQueue = [{ ref, requesterAgentId: 'peer', queuedAt: new Date(1).toISOString(), state: 'queued' }];
    expect(await cancel(id, 'lead', 'it is no longer needed')).toMatchObject({ status: 409, data: { error: 'already_started' } });
    expect(dev.taskQueue).toEqual([expect.objectContaining({ ref, requesterAgentId: 'peer', state: 'queued' })]);
  });
});
