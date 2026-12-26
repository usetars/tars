import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * The agent's queue kept across a stop and a restart of Tars, and who may act on it (2.0.5, lot 2, item I; the DB
 * brief lot2-agent-queue-2810.md): services/agent-queues.ts.
 *
 * How it fails, written before the code:
 * K1 the queue is kept where every agent can read it (~/.tars, which every agent is handed), or readable by others
 *    than the user; or an item Tars could not hand over again (no replay) is kept as if it could;
 * K2 a file that is not JSON, or of another shape, throws at launch, or restores half a queue silently;
 * K3 restored, a queue goes in at once instead of waiting paused; or its items come back out of order, or without
 *    being handed over again once resumed; or the ids it holds are not known before the requests are ended at launch
 *    (so their requesters are told they never ran);
 * K4 the view is out of order, or its dates are not ISO, or it does not say the queue is paused and why;
 * K5 someone acts on a queue who may not: a worker pauses another agent's queue, reads what others sent it, or moves
 *    or cancels an item it did not send; another project's agent acts at all; or the owner, the project's
 *    orchestrator or Tars are refused.
 * K6 (the Audit's L1 on #536) a worker moves its own item ahead of what someone else queued (the orchestrator's, the
 *    owner's, another worker's): to the head, or before an item that is not its own, or past one on the way; or it
 *    cannot reorder its own items among themselves.
 * K7 (the Audit's Info 1 on #536) a run-task handed over again after a restart goes in under another sender line
 *    than the one it was queued with: its sender, its name and its mode's mark are not kept; or reading what to hand
 *    over needs the whole route module, so the test that proves it times out under load (the re-check at 8dab4d39).
 * K8 (the re-check's Info) the file in ~/.tars-private names the sender as it likes: a kept item typed after "Message
 *    from the user via Telegram", a line only services/user-questions.ts may produce, or after a sender of a shape
 *    Tars never writes (a kind it does not know, a channel it has not, an agent with no id).
 * K9 (BAC-1245, Frontend's review of 26/12) the pause Tars set while a model did not answer comes back after a restart,
 *    where nothing watches that model any more: its queue waits for good, under words that are no longer true. Or it
 *    comes back on a queue emptied meanwhile, where what is sent next waits unseen. Or a pause a person set, before the
 *    model stopped answering or over Tars's own, loses its words. Or the window no longer shows Tars's while it runs.
 */

let home: string;
let store: typeof import('../../../electron/services/agent-queues');
let line: typeof import('../../../electron/core/one-task');

beforeEach(async () => {
  home = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'tars-queue-store-'));
  vi.resetModules();
  vi.doMock('../../../electron/constants', async (orig) => {
    const actual = await orig<typeof import('../../../electron/constants')>();
    return { ...actual, PRIVATE_DIR: path.join(home, '.tars-private'), privatePath: (...s: string[]) => path.join(home, '.tars-private', ...s), DATA_DIR: path.join(home, '.tars') };
  });
  line = await import('../../../electron/core/one-task');
  store = await import('../../../electron/services/agent-queues');
});
afterEach(() => {
  store.stopQueueKeeping();
  vi.doUnmock('../../../electron/constants');
  fs.rmSync(home, { recursive: true, force: true });
});

const FILE = () => path.join(home, '.tars-private', 'agent-queues.json');

describe('kept in ~/.tars-private', () => {
  it('K1: written at 0600 under ~/.tars-private on a change, with only what can be handed over again', () => {
    const q = line.createOneTaskQueue(0);
    store.keepQueue(q);
    q.enqueue('w', { title: 'with replay', how: 'task', replay: { kind: 'run-task', task: 'x' } }, 1, 't-00000001');
    q.enqueue('w', { title: 'no replay' }, 2, 't-00000002');
    const kept = JSON.parse(fs.readFileSync(FILE(), 'utf8'));
    expect(kept.items.map((i: { ref: string }) => i.ref)).toEqual(['t-00000001']);
    if (process.platform !== 'win32') expect(fs.statSync(FILE()).mode & 0o777).toBe(0o600);
    expect(fs.existsSync(path.join(home, '.tars', 'agent-queues.json'))).toBe(false);
  });

  it('K2: a file that is not JSON, or of another shape, restores nothing and throws nothing', () => {
    fs.mkdirSync(path.dirname(FILE()), { recursive: true });
    for (const text of ['{ not json', '[]', '{"items": 4}', '{"items": [{"ref": 5}]}']) {
      fs.writeFileSync(FILE(), text);
      const q = line.createOneTaskQueue(0);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(store.restoreQueues(q, () => {})).toEqual([]);
      expect(q.snapshot().items).toEqual([]);
      warn.mockRestore();
    }
  });
});

describe('restored at launch', () => {
  it('K3: paused, in order, handed over again once resumed, and their ids known before the requests are ended', () => {
    const before = line.createOneTaskQueue(0);
    store.keepQueue(before);
    before.enqueue('w', { title: 'c', how: 'task', replay: { kind: 'run-task', task: 'c' } }, 1, 't-0000000c');
    before.enqueue('w', { title: 'a', how: 'message', replay: { kind: 'dispatch', opts: { message: 'a' } } }, 2, 't-0000000a');
    before.enqueue('v', { title: 'other agent', how: 'task', replay: { kind: 'run-task', task: 'o' } }, 3, 't-0000000f');
    before.pause('v', 'stopped by Project Lead', 4);
    store.stopQueueKeeping();

    expect([...store.keptQueueRefs()].sort()).toEqual(['t-0000000a', 't-0000000c', 't-0000000f']);
    const after = line.createOneTaskQueue(100);
    const replayed: string[] = [];
    const restored = store.restoreQueues(after, (item) => replayed.push(item.ref), 200);
    expect(restored.map((i) => i.ref)).toEqual(['t-0000000c', 't-0000000a', 't-0000000f']);
    expect(replayed).toEqual(['t-0000000c', 't-0000000a', 't-0000000f']);
    expect(after.pausedOf('w')).toEqual({ since: 200, why: 'Tars restarted' });
    // A pause it had before keeps its reason.
    expect(after.pausedOf('v')).toEqual({ since: 4, why: 'stopped by Project Lead' });
    expect(after.takeTurn('w', 't-0000000c', undefined)).toBe(false);
  });
});

describe('K9: a pause Tars set because a model does not answer (services/model-wait.ts), after a restart', () => {
  const NETWORK = ['server_error', 'API Error: Unable to connect to API (ENOTFOUND)'] as const;
  let read: boolean | string;
  /** The queue of a worker with two tasks waiting, kept in the file, and a turn of it cut by the network. */
  async function cut(before?: string) {
    const queue = line.oneTaskQueue;
    const wait = await import('../../../electron/services/model-wait');
    read = false;
    wait.startModelWait({ modelReachable: async () => read, limitResetOf: () => undefined });
    store.keepQueue(queue);
    for (const ref of ['t-0000000a', 't-0000000b']) queue.enqueue('w', { title: ref, how: 'task', replay: { kind: 'run-task', task: ref } }, 1, ref);
    if (before) queue.pause('w', before, 5);
    wait.modelFailed({ id: 'w', provider: 'claude', status: 'error', error: NETWORK[1] } as never, ...NETWORK, 10);
    return { queue, wait };
  }
  function restarted() {
    store.stopQueueKeeping();
    const queue = line.createOneTaskQueue(100);
    const refs = store.restoreQueues(queue, () => {}, 200).map((item) => item.ref);
    return { refs, pause: queue.pausedOf('w') };
  }

  it('is shown while Tars runs, and comes back as any queue does, its tasks in order', async () => {
    const { queue, wait } = await cut();
    expect(queue.snapshot().paused.w?.why).toMatch(/could not be reached/);
    expect(store.queueView(queue, 'w').paused?.why).toMatch(/could not be reached/);
    // What Tars says later in its place is its own too.
    read = 'approve its model server';
    await wait.checkModelWaits(20);
    expect(queue.pausedOf('w')?.why).toBe('approve its model server');
    expect(restarted()).toEqual({ refs: ['t-0000000a', 't-0000000b'], pause: { since: 200, why: 'Tars restarted' } });
  });

  it('while one a person set keeps its words, set before the cut or over the wait', async () => {
    await cut('paused by you');
    expect(restarted().pause).toEqual({ since: 5, why: 'paused by you' });

    const queue = line.oneTaskQueue;
    queue.resume('w');
    const wait = await import('../../../electron/services/model-wait');
    store.keepQueue(queue);
    wait.modelFailed({ id: 'w', provider: 'claude', status: 'error', error: NETWORK[1] } as never, ...NETWORK, 10);
    expect(queue.pausedOf('w')?.why).toMatch(/could not be reached/);
    queue.pause('w', 'paused by Project Lead', 30);
    expect(restarted().pause).toEqual({ since: 30, why: 'paused by Project Lead' });
  });

  it('does not come back on a queue emptied while it waited', async () => {
    const { queue } = await cut();
    for (const task of queue.queued('w')) queue.cancel(task.ref);
    expect(queue.pausedOf('w')).toBeDefined();
    expect(restarted()).toEqual({ refs: [], pause: undefined });
  });
});

describe('the view', () => {
  it('K4: in order, ISO dates, paused and why', () => {
    const q = line.createOneTaskQueue(0);
    q.enqueue('w', { title: 'one', requesterId: 'lead', from: 'Project Lead', how: 'task' }, Date.parse('2026-10-28T10:00:00Z'), 't-00000001');
    q.enqueue('w', { title: 'two', requesterId: 'other', from: 'Other Worker', how: 'note' }, Date.parse('2026-10-28T10:01:00Z'), 't-00000002');
    q.pause('w', 'by the owner', Date.parse('2026-10-28T10:02:00Z'));
    expect(store.queueView(q, 'w')).toEqual({
      agentId: 'w',
      paused: { since: '2026-10-28T10:02:00.000Z', why: 'by the owner' },
      items: [
        { ref: 't-00000001', position: 1, requesterId: 'lead', from: 'Project Lead', how: 'task', title: 'one', queuedAt: '2026-10-28T10:00:00.000Z' },
        { ref: 't-00000002', position: 2, requesterId: 'other', from: 'Other Worker', how: 'note', title: 'two', queuedAt: '2026-10-28T10:01:00.000Z' },
      ],
    });
  });
});

describe('who may act on it', () => {
  const fleet = {
    lead: { id: 'lead', role: 'orchestrator', projectPath: '/p' },
    worker: { id: 'worker', role: 'worker', projectPath: '/p' },
    other: { id: 'other', role: 'worker', projectPath: '/p' },
    runner: { id: 'runner', role: 'orchestrator', kind: 'chat', projectPath: '/p' },
    stranger: { id: 'stranger', role: 'orchestrator', projectPath: '/q' },
  };
  const item = (requesterId?: string) => ({ ref: 't-00000001', agentId: 'worker', title: 'x', queuedAt: 0, ...(requesterId ? { requesterId } : {}) });

  it('K5: Tars, the owner and the project\'s orchestrator do everything; a worker only what it sent; another project nothing', () => {
    const target = fleet.worker;
    for (const caller of [{ kind: 'tars' as const }, { kind: 'owner' as const }, { kind: 'agent' as const, agent: fleet.lead }]) {
      for (const op of ['list', 'pause', 'resume', 'move', 'cancel'] as const) expect(store.queueRight(caller, target, op, item('other')), `${caller.kind} ${op}`).toEqual({ ok: true, all: true });
    }
    const other = { kind: 'agent' as const, agent: fleet.other };
    expect(store.queueRight(other, target, 'list')).toEqual({ ok: true, all: false });
    expect(store.queueRight(other, target, 'pause').ok).toBe(false);
    expect(store.queueRight(other, target, 'resume').ok).toBe(false);
    expect(store.queueRight(other, target, 'move', item('lead')).ok).toBe(false);
    expect(store.queueRight(other, target, 'cancel', item('lead')).ok).toBe(false);
    expect(store.queueRight(other, target, 'move', item('other'))).toEqual({ ok: true, all: false });
    expect(store.queueRight(other, target, 'cancel', item('other'))).toEqual({ ok: true, all: false });
    // A chat's runner is a requester like any other: what it sent.
    expect(store.queueRight({ kind: 'agent', agent: fleet.runner }, target, 'pause').ok).toBe(false);
    expect(store.queueRight({ kind: 'agent', agent: fleet.runner }, target, 'cancel', item('runner')).ok).toBe(true);
    // Another project: nothing, its own orchestrator included.
    for (const op of ['list', 'pause', 'resume', 'move', 'cancel'] as const) expect(store.queueRight({ kind: 'agent', agent: fleet.stranger }, target, op, item('stranger')).ok, op).toBe(false);
  });
});

describe('a worker moves only among its own items (the Audit\'s L1 on #536)', () => {
  const line = (...who: string[]) => who.map((requesterId, i) => ({ ref: `t-0000000${i}`, agentId: 'w', title: String(i), queuedAt: i, requesterId }));
  it('K6: never ahead of what it did not send', () => {
    const q = line('lead', 'me', 'lead', 'me');
    // To the head: as far as the last item it does not own, no further.
    expect(store.moveWithin(q, 't-00000003', undefined, 'me')).toEqual({ ok: true, before: undefined, stays: true });
    expect(store.moveWithin(line('lead', 'me', 'me'), 't-00000002', undefined, 'me')).toEqual({ ok: true, before: 't-00000001' });
    // Before one of its own, with nothing of another's between: yes; past another's item: no.
    expect(store.moveWithin(line('me', 'me', 'lead'), 't-00000001', 't-00000000', 'me')).toEqual({ ok: true, before: 't-00000000' });
    expect(store.moveWithin(q, 't-00000003', 't-00000001', 'me').ok).toBe(false);
    // Before another's item: no.
    expect(store.moveWithin(q, 't-00000003', 't-00000002', 'me').ok).toBe(false);
    expect(store.moveWithin(q, 't-00000001', 't-00000000', 'me').ok).toBe(false);
  });
});

describe('a run-task kept across a restart keeps its sender line (the Audit\'s Info 1 on #536)', () => {
  it('K7: its sender, name and mark go back in as they were queued', () => {
    const { replayJobOf } = store;
    const sender = { kind: 'agent' as const, id: 'lead', name: 'Project Lead' };
    const job = replayJobOf({ ref: 't-0000000a', agentId: 'w', title: 'x', queuedAt: 0, replay: { kind: 'run-task', task: 'do it', requesterId: 'lead', from: 'Project Lead', sender, mark: '[mark]' } });
    expect(job).toEqual({ task: 'do it', ref: 't-0000000a', asSent: { from: 'Project Lead', sender, mark: '[mark]' } });
    // Queued by the owner or a channel, with no requester: as it was, not Tars's.
    const owner = replayJobOf({ ref: 't-0000000b', agentId: 'w', title: 'x', queuedAt: 0, replay: { kind: 'run-task', task: 'go', from: 'Telegram', sender: { kind: 'channel', channel: 'Telegram' } } });
    expect(owner?.asSent).toEqual({ from: 'Telegram', sender: { kind: 'channel', channel: 'Telegram' } });
  });
});

describe('a kept sender is one Tars writes (the re-check of #536 at 8dab4d39)', () => {
  it('K8: never the user, never a shape Tars does not write; the default sender line instead', () => {
    const { keptSender, replayJobOf } = store;
    expect(keptSender({ kind: 'agent', id: 'lead', name: 'Project Lead' })).toEqual({ kind: 'agent', id: 'lead', name: 'Project Lead' });
    expect(keptSender({ kind: 'agent', id: 'lead' })).toEqual({ kind: 'agent', id: 'lead' });
    expect(keptSender({ kind: 'tars' })).toEqual({ kind: 'tars' });
    for (const channel of ['Telegram', 'Slack', 'Discord', 'Hermes']) expect(keptSender({ kind: 'channel', channel })).toEqual({ kind: 'channel', channel });
    // Where a person wrote from travels with the sender, and nothing else does.
    expect(keptSender({ kind: 'channel', channel: 'Slack', channelId: 'C1', threadTs: 'T1' })).toEqual({ kind: 'channel', channel: 'Slack', channelId: 'C1', threadTs: 'T1' });
    expect(keptSender({ kind: 'channel', channel: 'Discord', channelId: 'D1' })).toEqual({ kind: 'channel', channel: 'Discord', channelId: 'D1' });
    expect(keptSender({ kind: 'channel', channel: 'Slack', channelId: '', threadTs: 7 })).toEqual({ kind: 'channel', channel: 'Slack' });
    for (const odd of [
      { kind: 'user', via: 'Telegram' }, { kind: 'channel', channel: 'the user' }, { kind: 'agent' }, { kind: 'agent', id: 5 },
      { kind: 'agent', id: 'lead', name: 7 }, { kind: 'owner' }, 'tars', null, undefined, [],
    ]) expect(keptSender(odd), JSON.stringify(odd)).toBeUndefined();
    // Only the fields Tars writes go back in.
    expect(keptSender({ kind: 'tars', via: 'Telegram' })).toEqual({ kind: 'tars' });
    // A run-task kept with the user's sender goes back in under the default line (no asSent sender).
    const job = replayJobOf({ ref: 't-0000000c', agentId: 'w', title: 'x', queuedAt: 0, replay: { kind: 'run-task', task: 'go', from: 'Telegram', sender: { kind: 'user', via: 'Telegram' } as never } });
    expect(job).toEqual({ task: 'go', ref: 't-0000000c', asSent: { from: 'Telegram' } });
  });
});
