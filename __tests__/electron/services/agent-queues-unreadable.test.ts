// First: the home's guard, before anything loads electron/constants (throwaway-home.ts).
import '../../setup/throwaway-home';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DATA_DIR, PRIVATE_DIR } from '../../../electron/constants';
import { createOneTaskQueue, type OneTaskQueue, type QueuedTask } from '../../../electron/core/one-task';
import { enqueueRequest, setRequestsEndedHook, type RequestWorker } from '../../../electron/core/task-requests';
import { QUEUES_FILE, keepQueue, lastLookAtQueues, settleQueues, stopQueueKeeping } from '../../../electron/services/agent-queues';
import { assertThrowaway } from '../../setup/throwaway-dirs';
import { WINDOWS_ONLY, cutInTheMiddle, empty, heldByAnotherProgram, interruptedWrite, onWindows, refuseToRead } from '../../setup/unread-files';

/**
 * The tasks that wait their turn, at a start that cannot read their file (services/agent-queues.ts settleQueues).
 *
 * Every way it can fail, written before the code (2026-12-26):
 *  Q1. The file could not be read: the start writes an empty queue over it, and every task that waited is gone.
 *  Q2. A task queued since writes over it all the same.
 *  Q3. Each asker is told its task never ran, although the task is in the file and comes back later.
 *  Q4. Once the file reads, the tasks do not come back, or come back without being handed over again, or not paused, or
 *      nobody is told; or the ones queued since are lost.
 *  Q5. Once the file reads, a request it does not hold is never ended; or one made since the start is ended with them.
 *  Q6. A file cut in the middle, or emptied, is written over with no copy of it, or although no copy could be made.
 *  Q7. The temporary file of a write that was stopped keeps the tasks from coming back.
 *  Q8. A new install, or a file that reads, no longer goes as before: restored once, at once.
 *  Q9. The file was read at the start and cannot be at a write: that write goes over what nobody can read, or what it
 *      was to keep is written only if the queue changes again.
 * Q10. Tars quits before its next look, although the file reads by then: the tasks queued since are lost, or take the
 *      others' place; or the quit hands tasks over again, or tells of them, as a start does.
 * Q11. The file still cannot be read as Tars quits, and is written over.
 */

assertThrowaway({ DATA_DIR, PRIVATE_DIR });

const EVERY_MS = 20;
const FILE = QUEUES_FILE();
const replayOf = (task: string) => ({ kind: 'run-task' as const, task });
const refsOnDisk = () => (JSON.parse(fs.readFileSync(FILE, 'utf8')).items as Array<{ ref: string }>).map(i => i.ref);
const copies = () => fs.readdirSync(PRIVATE_DIR).filter(n => n.startsWith('agent-queues.json.unreadable-'));

/** What the last run left: two tasks that wait for the worker, and one request typed into a terminal that is gone. */
let worker: RequestWorker;
let ended: string[];
let giveBack: (() => void) | undefined;

function lastRun(): void {
  const before = createOneTaskQueue(0);
  keepQueue(before);
  for (const ref of ['t-0000000a', 't-0000000b']) {
    enqueueRequest(worker, 'lead', { ref });
    before.enqueue('w', { title: ref, how: 'task', requesterId: 'lead', replay: replayOf(ref) }, 1, ref);
  }
  stopQueueKeeping();
  enqueueRequest(worker, 'lead', { ref: 't-0000000c' });
}

function start(everyMs = EVERY_MS) {
  const queue: OneTaskQueue = createOneTaskQueue(100);
  const seen = { replayed: [] as string[], told: [] as string[][], saved: 0 };
  settleQueues(queue, {
    workers: () => [worker],
    resumed: new Set(),
    saved: () => { seen.saved += 1; },
    replay: (item: QueuedTask) => { seen.replayed.push(item.ref); },
    tell: (kept) => { seen.told.push(kept.map(i => i.ref)); },
  }, everyMs);
  return { queue, seen, waiting: () => queue.queued('w').map(i => i.ref) };
}
const requests = () => (worker.taskQueue ?? []).map(r => r.ref);

beforeEach(() => {
  fs.rmSync(PRIVATE_DIR, { recursive: true, force: true });
  fs.mkdirSync(PRIVATE_DIR, { recursive: true, mode: 0o700 });
  worker = { id: 'w' };
  ended = [];
  giveBack = undefined;
  setRequestsEndedHook((_worker, gone) => { ended.push(...gone.map(r => r.ref)); });
  for (const level of ['error', 'warn', 'log'] as const) vi.spyOn(console, level).mockImplementation(() => {});
});
afterEach(() => {
  stopQueueKeeping();
  setRequestsEndedHook(undefined);
  giveBack?.();
  vi.restoreAllMocks();
});

describe('(a) the rights of the file refused for a moment', () => {
  it('Q1, Q2, Q3. nothing is written over it, and no asker is told its task is lost', () => {
    lastRun();
    const before = fs.readFileSync(FILE);
    giveBack = refuseToRead(FILE);
    const tars = start();
    expect(ended).toEqual([]);
    tars.queue.enqueue('w', { title: 'since', replay: replayOf('since') }, 200, 't-0000000d');
    expect(copies()).toEqual([]);
    giveBack();
    giveBack = undefined;
    // Read at once, before the next look could put the two together.
    expect(fs.readFileSync(FILE).equals(before)).toBe(true);
  });

  it('Q4, Q5. once it reads, the tasks are back, paused and told, with the one queued since; what it does not hold is ended', async () => {
    lastRun();
    giveBack = refuseToRead(FILE);
    const tars = start();
    enqueueRequest(worker, 'lead', { ref: 't-0000000d' });
    tars.queue.enqueue('w', { title: 'since', replay: replayOf('since') }, 200, 't-0000000d');
    giveBack();
    giveBack = undefined;
    await vi.waitFor(() => expect(tars.seen.told).toEqual([['t-0000000a', 't-0000000b']]));
    expect(tars.seen.replayed).toEqual(['t-0000000a', 't-0000000b']);
    expect(tars.waiting().sort()).toEqual(['t-0000000a', 't-0000000b', 't-0000000d']);
    expect(tars.queue.pausedOf('w')?.why).toBe('Tars restarted');
    expect(refsOnDisk().sort()).toEqual(['t-0000000a', 't-0000000b', 't-0000000d']);
    expect(ended).toEqual(['t-0000000c']);
    expect(requests()).toEqual(['t-0000000a', 't-0000000b', 't-0000000d']);
    // Once, and kept from then on.
    await new Promise(resolve => setTimeout(resolve, EVERY_MS * 4));
    expect(tars.seen.told).toHaveLength(1);
    tars.queue.cancel('t-0000000a');
    expect(refsOnDisk().sort()).toEqual(['t-0000000b', 't-0000000d']);
  });
});

describe('(a) refused while Tars runs, or until it quits', () => {
  it('Q9. read at the start, refused at a write: not written over, and written by itself once it reads', async () => {
    lastRun();
    const tars = start();
    const before = fs.readFileSync(FILE);
    giveBack = refuseToRead(FILE);
    tars.queue.enqueue('w', { title: 'since', replay: replayOf('since') }, 200, 't-0000000d');
    giveBack();
    giveBack = undefined;
    // Read at once, before the next look could write it.
    expect(fs.readFileSync(FILE).equals(before)).toBe(true);
    await vi.waitFor(() => expect(refsOnDisk().sort()).toEqual(['t-0000000a', 't-0000000b', 't-0000000d']));
    expect(copies()).toEqual([]);
  });

  it('Q10. refused since the start, read as Tars quits: every task is in the file, and none is handed over or told', () => {
    lastRun();
    giveBack = refuseToRead(FILE);
    const tars = start(60_000);
    tars.queue.enqueue('w', { title: 'since', replay: replayOf('since') }, 200, 't-0000000d');
    giveBack();
    giveBack = undefined;
    lastLookAtQueues();
    expect(refsOnDisk().sort()).toEqual(['t-0000000a', 't-0000000b', 't-0000000d']);
    expect(tars.seen.replayed).toEqual([]);
    expect(tars.seen.told).toEqual([]);
    // Paused, so that a turn ending with its terminal takes none of them off the line.
    expect(tars.queue.takeTurn('w', tars.waiting()[0], undefined)).toBe(false);
  });

  it('Q10. refused at a write while Tars ran, read as it quits: the task is in the file', () => {
    lastRun();
    const tars = start(60_000);
    giveBack = refuseToRead(FILE);
    tars.queue.enqueue('w', { title: 'since', replay: replayOf('since') }, 200, 't-0000000d');
    giveBack();
    giveBack = undefined;
    lastLookAtQueues();
    expect(refsOnDisk().sort()).toEqual(['t-0000000a', 't-0000000b', 't-0000000d']);
  });

  it('Q11. still refused as Tars quits: nothing is written over it, and nothing looks again', async () => {
    lastRun();
    const before = fs.readFileSync(FILE);
    giveBack = refuseToRead(FILE);
    const tars = start();
    tars.queue.enqueue('w', { title: 'since', replay: replayOf('since') }, 200, 't-0000000d');
    lastLookAtQueues();
    giveBack();
    giveBack = undefined;
    await new Promise(resolve => setTimeout(resolve, EVERY_MS * 4));
    expect(fs.readFileSync(FILE).equals(before)).toBe(true);
    expect(tars.seen.told).toEqual([]);
  });
});

describe.each([['b', 'cut in the middle', cutInTheMiddle], ['c', 'of 0 byte', empty]] as const)('(%s) the file %s', (_letter, _how, damage) => {
  it('Q6. is copied byte for byte before the queue is written', () => {
    lastRun();
    const bytes = damage(FILE);
    const tars = start();
    tars.queue.enqueue('w', { title: 'since', replay: replayOf('since') }, 200, 't-0000000d');
    expect(copies()).toHaveLength(1);
    expect(fs.readFileSync(path.join(PRIVATE_DIR, copies()[0])).equals(bytes)).toBe(true);
    expect(refsOnDisk()).toEqual(['t-0000000d']);
  });
});

it.runIf(!onWindows)('(b) Q6. a file cut in the middle is not written over when no copy of it can be made', () => {
  lastRun();
  const bytes = cutInTheMiddle(FILE);
  // A folder that takes a file and does not say what it holds: no copy can be made there, though a write would hold.
  fs.chmodSync(PRIVATE_DIR, 0o300);
  let lists = true;
  try { fs.readdirSync(PRIVATE_DIR); } catch { lists = false; }
  try {
    start().queue.enqueue('w', { title: 'since', replay: replayOf('since') }, 200, 't-0000000d');
  } finally {
    fs.chmodSync(PRIVATE_DIR, 0o700);
  }
  expect(lists, 'the folder still lists: this test proves nothing here').toBe(false);
  expect(fs.readFileSync(FILE).equals(bytes)).toBe(true);
});

describe('(d) a write that was stopped, a file that reads, a new install', () => {
  it('Q7, Q8. half a file under the temporary name: every task comes back at once', () => {
    lastRun();
    interruptedWrite(FILE, JSON.stringify({ version: 1, items: [], paused: {} }));
    const tars = start();
    expect(tars.waiting()).toEqual(['t-0000000a', 't-0000000b']);
    expect(tars.seen).toEqual({ replayed: ['t-0000000a', 't-0000000b'], told: [['t-0000000a', 't-0000000b']], saved: 1 });
    expect(ended).toEqual(['t-0000000c']);
    expect(refsOnDisk()).toEqual(['t-0000000a', 't-0000000b']);
  });

  it('Q8. no file: nothing waits, and the first task queued is kept', () => {
    const tars = start();
    expect(tars.waiting()).toEqual([]);
    tars.queue.enqueue('w', { title: 'first', replay: replayOf('first') }, 200, 't-0000000e');
    expect(refsOnDisk()).toEqual(['t-0000000e']);
  });
});

describe('(e) the file another program holds open', () => {
  it.runIf(onWindows)(`${WINDOWS_ONLY}Q1, Q2, Q4. nothing is written over it, and the tasks come back once it is let go`, async () => {
    lastRun();
    const letGo = await heldByAnotherProgram(FILE);
    let tars: ReturnType<typeof start>;
    try {
      tars = start();
      tars.queue.enqueue('w', { title: 'since', replay: replayOf('since') }, 200, 't-0000000d');
      expect(ended).toEqual([]);
    } finally {
      await letGo();
    }
    await vi.waitFor(() => expect(tars.waiting().sort()).toEqual(['t-0000000a', 't-0000000b', 't-0000000d']));
    expect(refsOnDisk().sort()).toEqual(['t-0000000a', 't-0000000b', 't-0000000d']);
  }, 60_000);
});
