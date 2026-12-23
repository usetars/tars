import * as fs from 'fs';
import { randomUUID } from 'crypto';
import { pathKey } from '../platform/path-compare';
import { writeSecretFileSync } from '../utils/secret-file';
import { answerKey, asksFirst, type ConnectorCall } from './connector-calls';
import { hookChanges, type FolderHook, type FolderHooks } from './folder-hooks';

/**
 * The questions of the two protections, and the answers kept (BAC-1134): a folder's own hooks before an agent runs
 * any, and a connector's call before it sends or deletes. Only the person answers, from the window: no route reaches
 * this, and an orchestrator sees that a question waits, nothing more.
 *
 * Apart from permission-asks.ts, whose three rules are not these: a permission is held for one agent, goes back to the
 * CLI's own dialog when Tars lets go of it, and has a session. Here one question may be several agents', the person
 * answers in Tars or the answer is no, and a folder's question comes before any session.
 *
 * No answer is never a yes: an agent runs without the hooks, a call is refused, with a reason the agent reads.
 *
 * How often the person is asked is the owner's choice (Policy), read at each question. Until it is made, the choice
 * that asks most. The answers kept are in a file of ~/.tars-private, read once, at Tars's start.
 */

export type Policy = {
  /** Whose agents an answer about hooks covers. Not chosen: the agent's alone. */
  hooksAnswerCovers?: 'project' | 'agent';
  /** How long an answer about a send may be kept. Not chosen: never. The rest's may always be kept, for its tool. */
  sendAnswerLasts?: 'never' | 'chat' | 'always';
};

export type ProtectionAnswer = 'allow' | 'allow-once' | 'allow-chat' | 'allow-always' | 'deny';

type Asked = {
  id: string;
  /** What an allow names: the hooks, or the call with every field, as they were shown. */
  print: string;
  project: string;
  agentIds: string[];
  answers: ProtectionAnswer[];
  askedAt: string;
  until: string;
};
export type HooksQuestion = Asked & {
  about: 'hooks';
  hooks: FolderHook[];
  /** What changed since the last set allowed there, and when that was. */
  since?: { at: string; added: FolderHook[]; gone: FolderHook[]; stayed: FolderHook[] };
};
export type ConnectorQuestion = Asked & {
  about: 'connector';
  call: ConnectorCall;
  fields: Record<string, string>;
  withheld?: true;
  /** How many more of this agent's wait behind it. */
  behind: number;
};
export type ProtectionQuestion = HooksQuestion | ConnectorQuestion;

/** How an agent starts: with these hooks and no other, without any, or not at all. */
export type HooksOutcome =
  | { run: 'with'; print: string; hooks: FolderHook[] }
  | { run: 'without'; because: 'none' | 'unreadable' | 'refused' | 'nobody' }
  | { run: 'no'; because: 'stopped' | 'quit' };
export type ConnectorOutcome = { decision: 'allow' | 'deny'; reason?: string };

/** One decision, for the register: what it was about and where it went, never what the message says. */
export type Decided = { agentIds: string[]; project: string; decision: 'allow' | 'deny'; by: 'person' | 'kept' | 'delay' } & (
  | { about: 'hooks'; count: number }
  | { about: 'connector'; kind: ConnectorCall['kind']; server: string; tool: string; to: string[] }
);

type KeptHooks = { id: string; project: string; agentId?: string; print: string; decision: 'allow' | 'deny'; at: string; hooks: FolderHook[] };
type KeptSend = { id: string; project: string; key: string; server: string; tool: string; to: string[]; at: string };
export type KeptAnswer = ({ about: 'hooks' } & KeptHooks) | ({ about: 'connector' } & Omit<KeptSend, 'key'>);

export type AnswerRefusal = 'no-question' | 'another-question' | 'not-offered';
const REFUSALS: Record<AnswerRefusal, string> = {
  'no-question': 'Tars no longer asks this: it was answered, its delay passed, or its agent stopped',
  'another-question': 'What was read is not what is asked now: read the question again before you allow it',
  'not-offered': 'This question does not take that answer',
};

type HooksEntry = {
  scope: string; keptFor: { project: string; agentId?: string }; question: HooksQuestion;
  waiting: Map<string, Array<(o: HooksOutcome) => void>>; timer: ReturnType<typeof setTimeout>;
};
type ConnectorAsk = {
  agentId: string; project: string; conversationId?: string;
  /** The CLI's own id for the call, the same when it asks again. */
  callId: string;
  call: ConnectorCall;
  print: string;
  fields?: Record<string, string>;
  /** Tars did not get it whole: the person may refuse it, never allow it. */
  withheld?: boolean;
};
type ConnectorEntry = { id: string; ask: ConnectorAsk; waiting: Array<(o: ConnectorOutcome) => void>; shown?: { askedAt: string; until: string; timer: ReturnType<typeof setTimeout> } };

/** How long an answer waits for a CLI that asks again for the same call. */
const ANSWER_KEPT_MS = 60_000;

const INSTEAD = 'Do not ask again for the same call: go on with the rest, keep what you wanted to send or delete in a file, and say it in your report.';

const isTable = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const texts = (v: unknown): v is string[] => Array.isArray(v) && v.every((t) => typeof t === 'string');
const isHook = (v: unknown): v is FolderHook => isTable(v) && texts([v.event, v.kind, v.runs, v.from, v.print]) && texts(v.files);

/** What the file holds that Tars wrote; a record that is not whole is no answer. */
function readKept(file: string): { hooks: KeptHooks[]; sends: KeptSend[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') console.warn(`[protections] ${file} cannot be read: no answer is kept, Tars asks again`);
    return { hooks: [], sends: [] };
  }
  const list = (name: string) => (isTable(parsed) && Array.isArray(parsed[name]) ? parsed[name] as unknown[] : []);
  return {
    hooks: list('hooks').filter((r): r is KeptHooks => isTable(r) && texts([r.id, r.project, r.print, r.at])
      && (r.agentId === undefined || typeof r.agentId === 'string') && (r.decision === 'allow' || r.decision === 'deny')
      && Array.isArray(r.hooks) && r.hooks.every(isHook)),
    sends: list('sends').filter((r): r is KeptSend => isTable(r) && texts([r.id, r.project, r.key, r.server, r.tool, r.at]) && texts(r.to)),
  };
}

export function createProtections(deps: {
  /** Where the answers are kept: in ~/.tars-private, out of every agent's folders. */
  file: string;
  policy: () => Policy;
  /** The owner's delay (permission-asks.ts permissionHoldMs). */
  holdMs: () => number;
  /** The questions changed: the window reads them again. */
  changed: () => void;
  decided: (decision: Decided) => void;
}) {
  const kept = readKept(deps.file);
  const hookQuestions = new Map<string, HooksEntry>();
  /** Each agent's calls, in line: the first is the one shown. */
  const lines = new Map<string, ConnectorEntry[]>();
  const forChat = new Map<string, Set<string>>();
  const refused = new Map<string, Set<string>>();
  const answered = new Map<string, { outcome: ConnectorOutcome; until: number }>();
  let closed = false;

  function save(): void {
    try {
      writeSecretFileSync(deps.file, `${JSON.stringify(kept, null, 2)}\n`);
    } catch (err) {
      // The answer holds in this run; the next one asks again.
      console.error('[protections] the answers kept could not be written:', err instanceof Error ? err.message : err);
    }
  }

  // ---- a folder's hooks ----

  const covers = (project: string, agentId: string) =>
    (deps.policy().hooksAnswerCovers === 'project' ? { project: pathKey(project) } : { project: pathKey(project), agentId });
  const scopeOf = (r: { project: string; agentId?: string }) => JSON.stringify([r.project, r.agentId ?? null]);

  function settleHooks(entry: HooksEntry, outcome: HooksOutcome): void {
    clearTimeout(entry.timer);
    hookQuestions.delete(entry.question.id);
    for (const waiters of entry.waiting.values()) for (const go of waiters) go(outcome);
  }

  function askHooks(o: { agentId: string; project: string; found: FolderHooks }): Promise<HooksOutcome> {
    if (closed) return Promise.resolve({ run: 'no', because: 'quit' });
    const { found } = o;
    if (found.state === 'none') return Promise.resolve({ run: 'without', because: 'none' });
    if (found.state === 'unreadable') {
      console.warn(`[protections] ${o.agentId} runs without the hooks of its folder: ${found.file} is ${found.why}`);
      return Promise.resolve({ run: 'without', because: 'unreadable' });
    }
    const keptFor = covers(o.project, o.agentId);
    const scope = scopeOf(keptFor);
    const there = kept.hooks.filter((r) => scopeOf(r) === scope);
    const before = there.find((r) => r.print === found.print);
    if (before) {
      return Promise.resolve(before.decision === 'allow' ? { run: 'with', print: found.print, hooks: found.hooks } : { run: 'without', because: 'refused' });
    }
    return new Promise((go) => {
      const open = [...hookQuestions.values()].find((e) => e.scope === scope && e.question.print === found.print);
      if (open) {
        const waiters = open.waiting.get(o.agentId);
        if (waiters) waiters.push(go);
        else open.waiting.set(o.agentId, [go]);
        open.question.agentIds = [...open.waiting.keys()];
        deps.changed();
        return;
      }
      const holdMs = deps.holdMs();
      const last = there.filter((r) => r.decision === 'allow').at(-1);
      const entry: HooksEntry = {
        scope, keptFor,
        question: {
          about: 'hooks', id: randomUUID(), print: found.print, project: o.project, agentIds: [o.agentId], answers: ['allow', 'deny'], hooks: found.hooks,
          askedAt: new Date().toISOString(), until: new Date(Date.now() + holdMs).toISOString(),
          ...(last ? { since: { at: last.at, ...hookChanges(last.hooks, found.hooks) } } : {}),
        },
        waiting: new Map([[o.agentId, [go]]]),
        timer: setTimeout(() => {
          tellHooks(entry, 'deny', 'delay');
          settleHooks(entry, { run: 'without', because: 'nobody' });
          deps.changed();
        }, holdMs),
      };
      hookQuestions.set(entry.question.id, entry);
      deps.changed();
    });
  }

  function tellHooks(entry: HooksEntry, decision: 'allow' | 'deny', by: Decided['by']): void {
    const { agentIds, project, hooks } = entry.question;
    deps.decided({ about: 'hooks', agentIds: [...agentIds], project, decision, by, count: hooks.length });
  }

  function answerHooks(entry: HooksEntry, said: ProtectionAnswer): void {
    const { print, hooks } = entry.question;
    const decision = said === 'allow' ? 'allow' : 'deny';
    kept.hooks.push({ id: randomUUID(), ...entry.keptFor, print, decision, at: new Date().toISOString(), hooks });
    save();
    tellHooks(entry, decision, 'person');
    settleHooks(entry, decision === 'allow' ? { run: 'with', print, hooks } : { run: 'without', because: 'refused' });
  }

  // ---- a connector's call ----

  function answersFor(ask: ConnectorAsk): ProtectionAnswer[] {
    if (ask.withheld) return ['deny'];
    const { sendAnswerLasts } = deps.policy();
    if (answerKey(ask.call) === undefined) return ['allow-once', 'deny'];
    if (ask.call.kind === 'rest') return ['allow-once', 'allow-always', 'deny'];
    if (sendAnswerLasts === 'chat' && ask.conversationId) return ['allow-once', 'allow-chat', 'deny'];
    if (sendAnswerLasts === 'always') return ['allow-once', 'allow-always', 'deny'];
    return ['allow-once', 'deny'];
  }

  /** Whether an answer kept covers this call, under the choice the owner has made now. */
  function covered(ask: ConnectorAsk): boolean {
    const key = ask.withheld ? undefined : answerKey(ask.call);
    if (key === undefined) return false;
    const { sendAnswerLasts } = deps.policy();
    if (ask.call.kind !== 'rest' && sendAnswerLasts === 'chat') return !!ask.conversationId && !!forChat.get(ask.conversationId)?.has(key);
    if (ask.call.kind === 'rest' || sendAnswerLasts === 'always') return kept.sends.some((r) => r.key === key && r.project === pathKey(ask.project));
    return false;
  }

  function tellCall(ask: ConnectorAsk, decision: 'allow' | 'deny', by: Decided['by']): void {
    const { kind, server, tool, to } = ask.call;
    deps.decided({ about: 'connector', agentIds: [ask.agentId], project: ask.project, decision, by, kind, server, tool, to: [...to] });
  }

  const callName = (ask: ConnectorAsk) => JSON.stringify([ask.agentId, ask.callId, ask.print]);

  function settleCall(entry: ConnectorEntry, outcome: ConnectorOutcome): void {
    if (entry.shown) clearTimeout(entry.shown.timer);
    const { agentId } = entry.ask;
    const line = (lines.get(agentId) ?? []).filter((e) => e !== entry);
    if (line.length) lines.set(agentId, line);
    else lines.delete(agentId);
    const now = Date.now();
    for (const [name, a] of answered) if (a.until <= now) answered.delete(name);
    answered.set(callName(entry.ask), { outcome, until: now + ANSWER_KEPT_MS });
    for (const go of entry.waiting) go(outcome);
  }

  /** Shows the first of an agent's line, with its whole delay from now. */
  function showNext(agentId: string): void {
    const entry = lines.get(agentId)?.[0];
    if (!entry || entry.shown) return;
    const holdMs = deps.holdMs();
    entry.shown = {
      askedAt: new Date().toISOString(),
      until: new Date(Date.now() + holdMs).toISOString(),
      timer: setTimeout(() => {
        const minutes = Math.round(holdMs / 60_000);
        tellCall(entry.ask, 'deny', 'delay');
        settleCall(entry, { decision: 'deny', reason: `Nobody answered this question in Tars within ${minutes} minute${minutes === 1 ? '' : 's'}, so Tars refused it. ${INSTEAD}` });
        showNext(agentId);
        deps.changed();
      }, holdMs),
    };
  }

  function askConnector(ask: ConnectorAsk): Promise<ConnectorOutcome> {
    if (!asksFirst(ask.call.kind) && !ask.withheld) return Promise.resolve({ decision: 'allow' });
    if (closed) return Promise.resolve({ decision: 'deny', reason: `Tars is closing and cannot ask the person. ${INSTEAD}` });
    const just = answered.get(callName(ask));
    if (just && just.until > Date.now()) return Promise.resolve(just.outcome);
    if (refused.get(ask.agentId)?.has(ask.print)) {
      return Promise.resolve({ decision: 'deny', reason: `The person already refused this same call. ${INSTEAD}` });
    }
    if (covered(ask)) {
      tellCall(ask, 'allow', 'kept');
      return Promise.resolve({ decision: 'allow' });
    }
    return new Promise((go) => {
      const line = lines.get(ask.agentId) ?? [];
      const same = line.find((e) => callName(e.ask) === callName(ask));
      if (same) { same.waiting.push(go); return; }
      lines.set(ask.agentId, [...line, { id: randomUUID(), ask, waiting: [go] }]);
      showNext(ask.agentId);
      deps.changed();
    });
  }

  function answerCall(entry: ConnectorEntry, said: ProtectionAnswer): void {
    const { ask } = entry;
    const key = answerKey(ask.call);
    tellCall(ask, said === 'deny' ? 'deny' : 'allow', 'person');
    if (said === 'deny') {
      refused.set(ask.agentId, (refused.get(ask.agentId) ?? new Set()).add(ask.print));
      settleCall(entry, { decision: 'deny', reason: `The person refused it in Tars. ${INSTEAD}` });
    } else {
      if (said === 'allow-chat' && key && ask.conversationId) {
        forChat.set(ask.conversationId, (forChat.get(ask.conversationId) ?? new Set()).add(key));
      }
      if (said === 'allow-always' && key) {
        const { server, tool, to } = ask.call;
        kept.sends.push({ id: randomUUID(), project: pathKey(ask.project), key, server, tool, to: [...to], at: new Date().toISOString() });
        save();
      }
      settleCall(entry, { decision: 'allow' });
      // What waits and is now covered goes too, in this agent's line and the others'.
      for (const waiting of [...lines.values()].flat()) {
        if (!covered(waiting.ask)) continue;
        tellCall(waiting.ask, 'allow', 'kept');
        settleCall(waiting, { decision: 'allow' });
      }
    }
    for (const agentId of [...lines.keys()]) showNext(agentId);
  }

  // ---- the window ----

  function questions(): ProtectionQuestion[] {
    const calls = [...lines.values()].flatMap(([entry, ...behind]): ConnectorQuestion[] => (entry?.shown ? [{
      about: 'connector', id: entry.id, print: entry.ask.print, project: entry.ask.project, agentIds: [entry.ask.agentId], answers: answersFor(entry.ask),
      askedAt: entry.shown.askedAt, until: entry.shown.until, call: entry.ask.call, fields: { ...entry.ask.fields }, behind: behind.length,
      ...(entry.ask.withheld ? { withheld: true as const } : {}),
    }] : []));
    return [...[...hookQuestions.values()].map((e) => ({ ...e.question })), ...calls];
  }

  /** The person's answer to the question shown under this id. An allow names the print they read; a refusal may not. */
  function answer(id: string, said: unknown, print: unknown): { ok: true } | { ok: false; code: AnswerRefusal; error: string } {
    const no = (code: AnswerRefusal) => ({ ok: false as const, code, error: REFUSALS[code] });
    const question = questions().find((q) => q.id === id);
    if (!question) return no('no-question');
    if (print !== question.print && !(said === 'deny' && print === undefined)) return no('another-question');
    const taken = question.answers.find((a) => a === said);
    if (!taken) return no('not-offered');
    const hooks = hookQuestions.get(id);
    if (hooks) answerHooks(hooks, taken);
    else answerCall([...lines.values()].flat().find((e) => e.id === id)!, taken);
    deps.changed();
    return { ok: true };
  }

  /** The agent stopped or was removed: it starts from no later answer, and none of its calls goes. */
  function agentEnded(agentId: string): void {
    const waited = lines.has(agentId) || [...hookQuestions.values()].some((e) => e.waiting.has(agentId));
    for (const entry of [...hookQuestions.values()]) {
      const waiters = entry.waiting.get(agentId);
      if (!waiters) continue;
      entry.waiting.delete(agentId);
      entry.question.agentIds = [...entry.waiting.keys()];
      if (entry.waiting.size === 0) settleHooks(entry, { run: 'no', because: 'stopped' });
      for (const go of waiters) go({ run: 'no', because: 'stopped' });
    }
    for (const entry of lines.get(agentId) ?? []) settleCall(entry, { decision: 'deny', reason: 'The agent stopped before the person answered.' });
    refused.delete(agentId);
    if (waited) deps.changed();
  }

  return {
    askHooks,
    askConnector,
    questions,
    answer,
    agentEnded,
    /** A new turn: what the person refused in the last one may be asked again. */
    turnStarted(agentId: string): void { refused.delete(agentId); },
    conversationEnded(conversationId: string): void { forChat.delete(conversationId); },
    /** The answers kept in the file, for the page that takes them back. */
    kept(): KeptAnswer[] {
      return [
        ...kept.hooks.map((r) => ({ about: 'hooks' as const, ...r })),
        ...kept.sends.map(({ id, project, server, tool, to, at }) => ({ about: 'connector' as const, id, project, server, tool, to, at })),
      ];
    },
    /** Takes one back: the next start, or the next call, asks again. */
    forget(id: string): boolean {
      const before = kept.hooks.length + kept.sends.length;
      kept.hooks = kept.hooks.filter((r) => r.id !== id);
      kept.sends = kept.sends.filter((r) => r.id !== id);
      if (kept.hooks.length + kept.sends.length === before) return false;
      save();
      deps.changed();
      return true;
    },
    /** The quit: no agent starts from here, no call goes, and nothing is kept of a question nobody answered. */
    close(): void {
      if (closed) return;
      closed = true;
      for (const entry of [...hookQuestions.values()]) settleHooks(entry, { run: 'no', because: 'quit' });
      for (const entry of [...lines.values()].flat()) settleCall(entry, { decision: 'deny', reason: `Tars closed before the person answered. ${INSTEAD}` });
    },
  };
}

export type Protections = ReturnType<typeof createProtections>;
