import { privatePath } from '../constants';
import { endRequestsAtLaunch, type RequestWorker } from '../core/task-requests';
import { FileNotReadError, clearToWrite, jsonObject, readKeptFile, type KeptFile } from '../utils/kept-file';
import { writeSecretFileSync } from '../utils/secret-file';
import { outageLine } from './model-wait';
import type { OneTaskQueue, QueuedTask, QueueSnapshot } from '../core/one-task';
import type { MessageSender } from '../core/pty-manager';

/**
 * An agent's queue, kept across a stop and a restart of Tars, and who may act on it (2.0.5, lot 2, item I of the
 * resources plan; the DB brief lot2-agent-queue-2810.md).
 *
 * What the projects' orchestrators hit on 27 and 28/10 (their tars-feedback-2810.md): every task waiting its turn
 * was lost at a restart, with no list of what was lost, and a stop emptied the queue, so each item had to be sent
 * again by hand. The line of core/one-task.ts is written here at each change, with what hands each item over again
 * (its `replay`, set by the route that queued it), and restored at the next launch, paused: nothing goes in before
 * the owner or the orchestrator resumes it, and the orchestrator is told what waits. The pause Tars sets while a model
 * does not answer is not written: what would lift it ends with Tars (model-wait.ts).
 *
 * In ~/.tars-private (0600): what one agent sent another is not for every agent to read, and ~/.tars is handed to
 * every agent. Only an item Tars can hand over again is kept.
 *
 * A file that cannot be read is never written over (utils/kept-file.ts): it is read before each write. One refused at
 * the start is read again every few seconds, and what it holds joins the line then (settleQueues); one refused at a
 * write is written once it reads. Both have a last look as Tars quits (lastLookAtQueues). One that is damaged is copied
 * beside itself first.
 */

export const QUEUES_FILE = () => privatePath('agent-queues.json');

const VERSION = 1;

/** Only what can be handed over again: an item with no replay died with the run that queued it. */
function keptOf(snapshot: QueueSnapshot): QueueSnapshot {
  return { items: snapshot.items.filter((item) => item.replay !== undefined), paused: snapshot.paused };
}

let unsubscribe: (() => void) | undefined;
/** What the file held is in the line, or in a copy: it may be written whole. */
let taken = false;
let lookAgain: NodeJS.Timeout | undefined;
/** A write refused by a file that had been read is still to be made. */
let owed: NodeJS.Timeout | undefined;
let lastLook: (() => void) | undefined;

/** How often a file nobody could read is read again. */
const READ_AGAIN_MS = 5_000;

/** Writes the queue at each change from now on. */
export function keepQueue(queue: OneTaskQueue, everyMs: number = READ_AGAIN_MS): void {
  unsubscribe?.();
  const save = () => {
    clearTimeout(owed);
    owed = undefined;
    try {
      const found = readKept();
      // It reads since a moment ago only: its items join the line first (settleQueues).
      if (!taken && found.is === 'read') throw new FileNotReadError(QUEUES_FILE(), 'EAGAIN');
      clearToWrite(QUEUES_FILE(), found);
      taken = true;
      writeSecretFileSync(QUEUES_FILE(), `${JSON.stringify({ version: VERSION, ...keptOf(queue.snapshotToKeep()) }, null, 2)}\n`);
    } catch (err) {
      console.warn('[agent-queues] the queues could not be kept:', err instanceof Error ? err.message : err);
      // One refused since the start is looked at by settleQueues.
      if (!taken || !(err instanceof FileNotReadError)) return;
      owed = setTimeout(save, everyMs);
      owed.unref?.();
    }
  };
  lastLook = () => {
    clearInterval(lookAgain);
    lookAgain = undefined;
    if (taken && !owed) return;
    // Back in the line, paused, for the next start to hand over: this one hands nothing over and tells nobody.
    if (!taken) restoreQueues(queue, () => {});
    save();
    clearTimeout(owed);
    owed = undefined;
  };
  unsubscribe = queue.onChange(save);
  save();
}

/** As Tars quits: what a file that could not be read kept out of it is written if it reads now, beside what it holds. */
export function lastLookAtQueues(): void {
  lastLook?.();
}

export function stopQueueKeeping(): void {
  unsubscribe?.();
  unsubscribe = undefined;
  clearInterval(lookAgain);
  lookAgain = undefined;
  clearTimeout(owed);
  owed = undefined;
  lastLook = undefined;
  taken = false;
}

/** The file, read: absent, read, or unreadable; one that is no queue file of this version is damaged. */
function readKept(): KeptFile<QueueSnapshot> {
  return readKeptFile(QUEUES_FILE(), (text) => {
    const parsed = jsonObject(text);
    if (!Array.isArray(parsed.items)) throw new SyntaxError('no list of items');
    const items = parsed.items.filter((i): i is QueuedTask => !!i && typeof i === 'object'
      && typeof (i as QueuedTask).ref === 'string' && typeof (i as QueuedTask).agentId === 'string' && typeof (i as QueuedTask).title === 'string'
      && typeof (i as QueuedTask).queuedAt === 'number' && (i as QueuedTask).replay !== undefined);
    if (items.length !== parsed.items.length) throw new SyntaxError('an item of another shape');
    const paused = parsed.paused && typeof parsed.paused === 'object' && !Array.isArray(parsed.paused) ? parsed.paused as QueueSnapshot['paused'] : {};
    return { items, paused };
  });
}

/** The ids the kept queues hold: their requests are not ended at launch (core/task-requests.ts endRequestsAtLaunch). */
export function keptQueueRefs(found: KeptFile<QueueSnapshot> = readKept()): Set<string> {
  return new Set(found.is === 'read' ? found.value.items.map((item) => item.ref) : []);
}

/**
 * The kept queues back in the line, each agent's paused (`Tars restarted`, unless it was paused already, which keeps
 * its reason), and each item handed to `replay`, in order, which waits for its turn as the route that queued it did.
 */
export function restoreQueues(queue: OneTaskQueue, replay: (item: QueuedTask) => void, now: number = Date.now(), found: KeptFile<QueueSnapshot> = readKept()): QueuedTask[] {
  if (found.is === 'unreadable') console.warn(`[agent-queues] ${QUEUES_FILE()} is not a queue Tars can read (${found.why}): nothing restored from it`);
  if (found.is !== 'read') return [];
  taken = true;
  const restored = queue.restore(found.value);
  for (const agentId of new Set(restored.map((item) => item.agentId))) {
    if (!queue.pausedOf(agentId)) queue.pause(agentId, 'Tars restarted', now);
  }
  for (const item of restored) {
    try { replay(item); } catch (err) { console.warn(`[agent-queues] ${item.ref} could not be handed over again:`, err); }
  }
  return restored;
}

/** What a start does with the queues of the run before (main.ts). */
export interface QueuesAtLaunch {
  workers(): Iterable<RequestWorker>;
  /** The workers the resume restarts: the work they had in hand is not ended. */
  resumed: ReadonlySet<string>;
  /** The workers' requests changed: they are to be saved. */
  saved(): void;
  replay(item: QueuedTask): void;
  /** What came back, paused. */
  tell(kept: QueuedTask[]): void;
}

/**
 * At launch: the requests the run before left are ended, but those the queues kept, whose items are back in the line,
 * paused; and the queues are kept from now on.
 *
 * With a file nobody can read now, which requests wait in it is not known: none that was still queued is ended, and
 * nothing is written. Once it reads, its items join the line, and the requests of then that it does not hold are ended.
 */
export function settleQueues(queue: OneTaskQueue, at: QueuesAtLaunch, everyMs: number = READ_AGAIN_MS): void {
  const comeBack = (found: KeptFile<QueueSnapshot>) => {
    const restored = restoreQueues(queue, at.replay, undefined, found);
    keepQueue(queue, everyMs);
    at.tell(restored);
  };
  const found = readKept();
  if (found.is !== 'unreadable' || found.bytes) {
    endRequestsAtLaunch(at.workers(), at.resumed, keptQueueRefs(found));
    at.saved();
    comeBack(found);
    return;
  }
  console.error(`[agent-queues] ${QUEUES_FILE()} cannot be read (${found.why}): nothing is written over it, and it is read again every ${everyMs / 1000} s`);
  const requestsOf = (workers: Iterable<RequestWorker>) => [...workers].flatMap((worker) => worker.taskQueue ?? []);
  const unknown = new Set(requestsOf(at.workers()).filter((request) => request.state === 'queued').map((request) => request.ref));
  endRequestsAtLaunch(at.workers(), at.resumed, unknown);
  at.saved();
  keepQueue(queue, everyMs);
  lookAgain = setInterval(() => {
    const again = readKept();
    if (again.is === 'unreadable' && !again.bytes) return;
    clearInterval(lookAgain);
    lookAgain = undefined;
    const kept = keptQueueRefs(again);
    const workers = [...at.workers()];
    const stay = new Set(requestsOf(workers).map((request) => request.ref).filter((ref) => kept.has(ref) || !unknown.has(ref)));
    endRequestsAtLaunch(workers, new Set(workers.map((worker) => worker.id)), stay);
    at.saved();
    comeBack(again);
  }, everyMs);
  lookAgain.unref?.();
}

const CHANNELS = new Set(['Telegram', 'Slack', 'Discord', 'Hermes']);

/**
 * A kept sender, as one Tars writes it, or nothing (the re-check of #536 at 8dab4d39). The file is Tars's, but it is
 * read back as it is: never "the user" (a line only services/user-questions.ts produces, from the user's own chat),
 * never a shape Tars does not write. Nothing means the default line of the replay: Tars's, or its requester's.
 */
export function keptSender(raw: unknown): MessageSender | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const s = raw as { kind?: unknown; id?: unknown; name?: unknown; channel?: unknown; channelId?: unknown; threadTs?: unknown };
  if (s.kind === 'tars') return { kind: 'tars' };
  if (s.kind === 'channel' && typeof s.channel === 'string' && CHANNELS.has(s.channel)) {
    return {
      kind: 'channel', channel: s.channel as 'Telegram',
      ...(typeof s.channelId === 'string' && s.channelId ? { channelId: s.channelId } : {}),
      ...(typeof s.threadTs === 'string' && s.threadTs ? { threadTs: s.threadTs } : {}),
    };
  }
  if (s.kind === 'agent' && typeof s.id === 'string' && s.id && (s.name === undefined || typeof s.name === 'string')) {
    return { kind: 'agent', id: s.id, ...(s.name !== undefined ? { name: s.name as string } : {}) };
  }
  return undefined;
}

/** What a run-task waiting its turn keeps, to be handed over again: its sender line as it was queued (the Audit's Info 1 on #536). */
export interface RunTaskReplay { kind: 'run-task'; task: string; model?: string; requesterId?: string; from?: string; sender?: MessageSender; mark?: string; gate?: true }

/** What a kept run-task hands runInTerminal after a restart (api-routes/agent-routes.ts): the task, and its sender line. */
export function replayJobOf(item: QueuedTask): { task: string; ref: string; model?: string; gate?: true; asSent?: { from?: string; sender?: MessageSender; mark?: string } } | undefined {
  const replay = item.replay as RunTaskReplay | undefined;
  if (replay?.kind !== 'run-task') return undefined;
  const sender = keptSender(replay.sender);
  const asSent = { ...(replay.from ? { from: replay.from } : {}), ...(sender ? { sender } : {}), ...(replay.mark ? { mark: replay.mark } : {}) };
  return { task: replay.task, ref: item.ref, ...(replay.model ? { model: replay.model } : {}), ...(replay.gate === true ? { gate: true as const } : {}), ...(Object.keys(asSent).length ? { asSent } : {}) };
}

export interface QueueItemView {
  ref: string;
  position: number;
  requesterId?: string;
  from?: string;
  how?: QueuedTask['how'];
  title: string;
  queuedAt: string;
}

export interface QueueView {
  agentId: string;
  paused?: { since: string; why: string };
  /** Its model cannot be reached, and it goes on by itself (services/model-wait.ts): the line that says so. */
  modelWait?: string;
  items: QueueItemView[];
}

/** An agent's queue as the window, the API and get_agent show it; `only`: the items one requester sent. */
export function queueView(queue: OneTaskQueue, agentId: string, only?: string): QueueView {
  const pause = queue.pausedOf(agentId);
  const modelWait = outageLine({ id: agentId });
  return {
    agentId,
    ...(pause ? { paused: { since: new Date(pause.since).toISOString(), why: pause.why } } : {}),
    ...(modelWait ? { modelWait } : {}),
    items: queue.queued(agentId)
      .map((t, i) => ({ t, position: i + 1 }))
      .filter(({ t }) => only === undefined || t.requesterId === only)
      .map(({ t, position }) => ({
        ref: t.ref, position,
        ...(t.requesterId ? { requesterId: t.requesterId } : {}),
        ...(t.from ? { from: t.from } : {}),
        ...(t.how ? { how: t.how } : {}),
        title: t.title, queuedAt: new Date(t.queuedAt).toISOString(),
      })),
  };
}

export type QueueOp = 'list' | 'pause' | 'resume' | 'move' | 'cancel';
export type QueueCaller =
  | { kind: 'tars' }
  | { kind: 'owner' }
  | { kind: 'agent'; agent: { id: string; role?: string; kind?: string; projectPath: string } };
export type QueueRight = { ok: true; all: boolean } | { ok: false; reason: string };

/**
 * Who may act on an agent's queue: Tars and the owner (the window), and the project's orchestrator, on everything;
 * any other agent of the project (a worker, a chat's runner) only on what it sent itself: it reads only its own
 * items, moves and cancels only those, and pauses or resumes nothing. Another project's agent, nothing.
 */
export function queueRight(caller: QueueCaller, target: { id: string; projectPath: string }, op: QueueOp, item?: Pick<QueuedTask, 'requesterId'>): QueueRight {
  if (caller.kind !== 'agent') return { ok: true, all: true };
  const { agent } = caller;
  if (agent.projectPath !== target.projectPath) return { ok: false, reason: 'This agent belongs to another project: its queue is not yours to act on.' };
  if (agent.role === 'orchestrator' && agent.kind !== 'chat') return { ok: true, all: true };
  if (op === 'list') return { ok: true, all: false };
  if (op === 'pause' || op === 'resume') return { ok: false, reason: "Only the project's orchestrator or the owner pauses or resumes an agent's queue: ask your orchestrator." };
  if (item?.requesterId === agent.id) return { ok: true, all: false };
  return { ok: false, reason: 'You did not send this item: only its sender, the project\'s orchestrator or the owner may act on it.' };
}

/**
 * Where a worker's own item may go when it moves it (the Audit's L1 on #536): only among its own items, never ahead
 * of what someone else queued (the orchestrator's, the owner's, another's). To the head means just after the last
 * item ahead of it that it does not own (`stays` when that is where it is already); before one of its own, only with
 * nothing of another's between. `before` is what to hand the line's move.
 */
export function moveWithin(line: Array<Pick<QueuedTask, 'ref' | 'requesterId'>>, ref: string, before: string | undefined, callerId: string):
  { ok: true; before: string | undefined; stays?: true } | { ok: false; reason: string } {
  const at = line.findIndex((t) => t.ref === ref);
  if (at < 0) return { ok: false, reason: `${ref} is not in this queue.` };
  const notMine = (t: Pick<QueuedTask, 'requesterId'>) => t.requesterId !== callerId;
  if (before === undefined) {
    let target = 0;
    for (let i = at - 1; i >= 0; i--) if (notMine(line[i])) { target = i + 1; break; }
    return target === at ? { ok: true, before: undefined, stays: true } : { ok: true, before: line[target].ref };
  }
  const to = line.findIndex((t) => t.ref === before);
  if (to < 0) return { ok: false, reason: `${before} is not in this queue.` };
  const passed = to < at ? line.slice(to, at) : [line[to]];
  if (passed.some(notMine)) return { ok: false, reason: 'You may move your item only among your own: never ahead of what the orchestrator, the owner or another agent queued.' };
  return { ok: true, before };
}
