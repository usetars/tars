import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { connectorCall } from '../../../electron/services/connector-calls';
import type { FolderHook, FolderHooks } from '../../../electron/services/folder-hooks';
import { createProtections, type Decided, type Policy } from '../../../electron/services/protection-asks';

/**
 * The questions of the two protections and the answers kept (services/protection-asks.ts).
 *
 * The rules, written before the code.
 * A folder's hooks:
 *  1. No hook: the agent runs, nobody is asked. Hooks that cannot be read: it runs without them, nobody is asked.
 *  2. Asked once for one set of hooks: every agent that waits on it is named, and one answer lets them all go on.
 *  3. Allowed: with those hooks, now and at every later start, after Tars restarts too. Refused: without them, the same.
 *  4. Other hooks are another question. Each set answered stays answered: two copies of a project with different hooks
 *     never undo each other's answer.
 *  5. Nobody answers within the owner's delay: without them, and nothing is kept, so the next start asks again.
 *  6. One answer covers the project, or the agent alone, as the owner chose; until the owner chose, the agent alone. An
 *     answer given for an agent never becomes the project's when the choice changes.
 *  7. An agent stopped while it waits never starts from a later answer; the others go on waiting. A quit starts none.
 *  8. The question says what changed since the last set allowed there.
 * A connector's call:
 *  9. A call that reads goes, unasked. Anything else waits for the person.
 * 10. The answers offered are the ones the owner's choice allows, and no other is taken: once; for the chat; always.
 *     Until the owner chose, once. A deletion is only ever allowed once, whatever the choice and the answers kept. The
 *     owner's choice is about sends: a call of the rest may always be allowed for good, for its tool, unless it may delete.
 * 11. Kept for the chat: that conversation, that key, until it ends. Kept always: that project, that key, until the
 *     person takes it back, which holds from the next call. Neither is read under a stricter choice made since, but for
 *     the rest's, which no choice is about.
 * 12. An agent's questions wait in line, one shown at a time, each with its whole delay from when it is shown. Each ends
 *     by its own answer.
 * 13. Nobody answers, the agent stops, Tars quits: refused, with a reason the agent reads.
 * 14. The same call refused by the person is refused again unasked until the agent's next turn.
 * 15. The same call asked again, by its id, joins its question; asked again just after the answer, it gets that answer.
 *     The same id with other fields is another question.
 * Both:
 * 16. An allow names the print of what was shown; another one, a question gone, or one Tars could not show whole takes
 *     no allow.
 * 17. A kept file that is not one Tars wrote allows nothing. What a message says is in no kept answer and in no decision told.
 */

const MINUTE = 60_000;
let dir: string;
let file: string;
let policy: Policy;
let told: Decided[];
let changes: number;

const start = () => createProtections({
  file, policy: () => policy, holdMs: () => 10 * MINUTE,
  changed: () => { changes++; }, decided: (d) => { told.push(d); },
});
let tars: ReturnType<typeof start>;

beforeEach(() => {
  vi.useFakeTimers();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'protections-'));
  file = path.join(dir, 'private', 'protections.json');
  policy = { hooksAnswerCovers: 'project', sendAnswerLasts: 'chat' };
  told = [];
  changes = 0;
  tars = start();
});

afterEach(() => {
  tars.close();
  vi.useRealTimers();
  fs.rmSync(dir, { recursive: true, force: true });
});

const hook = (runs: string): FolderHook => ({ event: 'Stop', kind: 'command', runs, from: '.claude/settings.json', files: [], print: `p-${runs}` });
const hooks = (...runs: string[]): FolderHooks => ({ state: 'read', hooks: runs.map(hook), print: `set-${runs.join('+')}` });
const askHooks = (agentId: string, found: FolderHooks = hooks('a'), project = '/work/atlas') => tars.askHooks({ agentId, project, found });
/** Whether a promise is settled now, and with what. */
const now = async <T>(p: Promise<T>): Promise<T | 'waiting'> => {
  await vi.advanceTimersByTimeAsync(0);
  return Promise.race([p, Promise.resolve('waiting' as const)]);
};
const only = () => {
  const all = tars.questions();
  expect(all).toHaveLength(1);
  return all[0];
};
const answer = (said: string, q = only()) => tars.answer(q.id, said, q.print);

describe("a folder's hooks", () => {
  it('asks nobody when there is none or when they cannot be read (1)', async () => {
    expect(await askHooks('one', { state: 'none' })).toEqual({ run: 'without', because: 'none' });
    expect(await askHooks('one', { state: 'unreadable', file: '.claude/settings.json', why: 'not JSON' })).toEqual({ run: 'without', because: 'unreadable' });
    expect(tars.questions()).toEqual([]);
  });

  it('asks once for two agents, and one answer lets both go on (2)', async () => {
    const one = askHooks('one');
    const two = askHooks('two');
    expect(only()).toMatchObject({ about: 'hooks', agentIds: ['one', 'two'], answers: ['allow', 'deny'] });
    expect(answer('allow')).toEqual({ ok: true });
    expect(await one).toMatchObject({ run: 'with', print: 'set-a' });
    expect(await two).toMatchObject({ run: 'with', print: 'set-a' });
    expect(tars.questions()).toEqual([]);
  });

  it.each([['allow', 'with'], ['deny', 'without']])('keeps %s, after a restart of Tars too (3)', async (said, run) => {
    const one = askHooks('one');
    answer(said);
    expect((await one).run).toBe(run);
    expect((await askHooks('two')).run).toBe(run);
    tars.close();
    tars = start();
    expect((await askHooks('three')).run).toBe(run);
    expect(tars.questions()).toEqual([]);
  });

  it('asks again for other hooks, and keeps every set answered (4)', async () => {
    void askHooks('one');
    answer('allow');
    const other = askHooks('two', hooks('a', 'b'));
    expect(await now(other)).toBe('waiting');
    answer('deny');
    expect((await other).run).toBe('without');
    expect((await askHooks('one')).run).toBe('with');
    expect((await askHooks('two', hooks('a', 'b'))).run).toBe('without');
  });

  it('runs without them at the delay, and asks again at the next start (5)', async () => {
    const one = askHooks('one');
    await vi.advanceTimersByTimeAsync(10 * MINUTE - 1);
    expect(await now(one)).toBe('waiting');
    await vi.advanceTimersByTimeAsync(1);
    expect(await one).toEqual({ run: 'without', because: 'nobody' });
    expect(await now(askHooks('one'))).toBe('waiting');
  });

  it("asks each agent when an answer covers the agent, and never widens an agent's answer (6)", async () => {
    policy = { hooksAnswerCovers: 'agent' };
    const one = askHooks('one');
    const two = askHooks('two');
    expect(tars.questions().map((q) => q.agentIds)).toEqual([['one'], ['two']]);
    answer('allow', tars.questions()[0]);
    expect((await one).run).toBe('with');
    expect(await now(two)).toBe('waiting');
    policy = { hooksAnswerCovers: 'project' };
    expect(await now(askHooks('three'))).toBe('waiting');
  });

  it('asks each agent until the owner chose (6)', () => {
    policy = {};
    void askHooks('one');
    void askHooks('two');
    expect(tars.questions()).toHaveLength(2);
  });

  it('never starts an agent stopped while it waited, and lets the others go on (7)', async () => {
    const one = askHooks('one');
    const two = askHooks('two');
    tars.agentEnded('one');
    expect(await one).toEqual({ run: 'no', because: 'stopped' });
    expect(only().agentIds).toEqual(['two']);
    answer('allow');
    expect((await two).run).toBe('with');
    const three = askHooks('three', hooks('b'));
    tars.agentEnded('three');
    expect(await three).toEqual({ run: 'no', because: 'stopped' });
    expect(tars.questions()).toEqual([]);
  });

  it('starts none at a quit, and asks again after (7)', async () => {
    const one = askHooks('one');
    tars.close();
    expect(await one).toEqual({ run: 'no', because: 'quit' });
    tars = start();
    expect(await now(askHooks('one'))).toBe('waiting');
  });

  it('says what changed since the last set allowed there (8)', () => {
    void askHooks('one', hooks('a', 'b'));
    expect(only().since).toBeUndefined();
    answer('allow');
    void askHooks('one', hooks('b', 'c'));
    const { since } = only();
    expect([since?.added, since?.gone, since?.stayed].map((l) => l?.map((h) => h.runs))).toEqual([['c'], ['a'], ['b']]);
    expect(since?.at).toBeTruthy();
  });
});

type Ask = { agent?: string; chat?: string; id?: string; project?: string; withheld?: boolean };
let calls = 0;
const ask = (tool: string, input: Record<string, unknown>, o: Ask = {}) => tars.askConnector({
  agentId: o.agent ?? 'one', project: o.project ?? '/work/atlas', conversationId: o.chat ?? 'chat-1', callId: o.id ?? `call-${++calls}`,
  call: connectorCall(`mcp__gmail__${tool}`, input)!, print: `${tool} ${JSON.stringify(input)}`,
  ...(o.withheld ? { withheld: true } : {}),
});
const TO = { to: 'testers@atlas.example' };

describe("a connector's call", () => {
  it('lets a call that reads go, unasked (9)', async () => {
    expect(await ask('search_shelves', TO)).toEqual({ decision: 'allow' });
    expect(tars.questions()).toEqual([]);
  });

  it.each(['send_crate', 'delete_crate', 'tidy', 'create_crate'])('holds %s for the person (9)', async (tool) => {
    const one = ask(tool, TO);
    expect(await now(one)).toBe('waiting');
    expect(only()).toMatchObject({ about: 'connector', agentIds: ['one'] });
    answer('allow-once');
    expect(await one).toMatchObject({ decision: 'allow' });
  });

  it('offers what the owner chose, and takes nothing else (10)', async () => {
    const offered = (lasts: Policy['sendAnswerLasts'], tool = 'send_email', input = TO) => {
      policy = { sendAnswerLasts: lasts };
      void ask(tool, input, { agent: `${lasts}-${tool}` });
      const q = tars.questions().at(-1)!;
      return { q, answers: q.answers };
    };
    expect(offered(undefined).answers).toEqual(['allow-once', 'deny']);
    expect(offered('never').answers).toEqual(['allow-once', 'deny']);
    expect(offered('chat').answers).toEqual(['allow-once', 'allow-chat', 'deny']);
    expect(offered('always').answers).toEqual(['allow-once', 'allow-always', 'deny']);
    for (const lasts of ['chat', 'always'] as const) expect(offered(lasts, 'delete_file').answers).toEqual(['allow-once', 'deny']);
    const { q } = offered('never', 'send_message');
    for (const said of ['allow-chat', 'allow-always', 'allow', 'yes', '']) expect(answer(said, q)).toMatchObject({ ok: false, code: 'not-offered' });
  });

  it('keeps an answer for the chat: that conversation, those destinations, until it ends (11)', async () => {
    void ask('send_email', TO);
    answer('allow-chat');
    expect(await ask('send_email', { ...TO, subject: 'another' })).toMatchObject({ decision: 'allow' });
    expect(await now(ask('send_email', { ...TO, bcc: 'x@else.example' }, { agent: 'two' }))).toBe('waiting');
    expect(await now(ask('send_email', TO, { agent: 'three', chat: 'chat-2' }))).toBe('waiting');
    expect(await now(ask('delete_message', TO, { agent: 'four' }))).toBe('waiting');
    tars.conversationEnded('chat-1');
    expect(await now(ask('send_email', TO, { agent: 'five' }))).toBe('waiting');
  });

  it('keeps an answer always, for that project, until it is taken back (11)', async () => {
    policy = { sendAnswerLasts: 'always' };
    void ask('send_email', TO);
    answer('allow-always');
    tars.close();
    tars = start();
    expect(await ask('send_email', TO, { agent: 'two', chat: 'chat-9' })).toMatchObject({ decision: 'allow' });
    expect(await now(ask('send_email', TO, { agent: 'three', project: '/work/other' }))).toBe('waiting');
    const [kept] = tars.kept();
    expect(kept).toMatchObject({ about: 'connector', project: '/work/atlas', server: 'gmail', tool: 'send_email', to: ['testers@atlas.example'] });
    expect(tars.forget(kept.id)).toBe(true);
    expect(tars.forget(kept.id)).toBe(false);
    expect(await now(ask('send_email', TO, { agent: 'four' }))).toBe('waiting');
  });

  it.each([undefined, 'never', 'chat', 'always'] as const)('asks once for a tool of the rest, and keeps the answer for that tool, sends being kept %s (10, 11)', async (lasts) => {
    policy = { sendAnswerLasts: lasts };
    const one = ask('create_crate', { title: 'one' });
    expect(only().answers).toEqual(['allow-once', 'allow-always', 'deny']);
    answer('allow-always');
    expect(await one).toMatchObject({ decision: 'allow' });
    tars.close();
    tars = start();
    expect(await ask('create_crate', { title: 'two' }, { agent: 'two', chat: 'chat-9' })).toMatchObject({ decision: 'allow' });
    expect(await now(ask('update_crate', { title: 'two' }, { agent: 'three' }))).toBe('waiting');
    expect(await now(ask('create_crate', { title: 'two' }, { agent: 'four', project: '/work/other' }))).toBe('waiting');
    expect(await now(ask('create_crate', { action: 'delete' }, { agent: 'five' }))).toBe('waiting');
    expect(tars.questions().at(-1)!.answers).toEqual(['allow-once', 'deny']);
  });

  it('reads no kept answer under a stricter choice made since (11)', async () => {
    policy = { sendAnswerLasts: 'always' };
    void ask('send_email', TO);
    answer('allow-always');
    policy = { sendAnswerLasts: 'chat' };
    expect(await now(ask('send_email', TO, { agent: 'two' }))).toBe('waiting');
    policy = { sendAnswerLasts: 'never' };
    expect(await now(ask('send_email', TO, { agent: 'three' }))).toBe('waiting');
  });

  it("shows an agent's questions one at a time, each with its whole delay (12)", async () => {
    const one = ask('send_email', TO);
    const two = ask('delete_file', { id: '1' });
    expect(only().call?.tool).toBe('send_email');
    await vi.advanceTimersByTimeAsync(9 * MINUTE);
    answer('deny');
    expect(await one).toMatchObject({ decision: 'deny' });
    expect(only().call?.tool).toBe('delete_file');
    await vi.advanceTimersByTimeAsync(9 * MINUTE);
    expect(await now(two)).toBe('waiting');
    answer('allow-once');
    expect(await two).toMatchObject({ decision: 'allow' });
  });

  it('answers the next in line by itself when a kept answer now covers it (12)', async () => {
    void ask('send_email', { ...TO, subject: 'one' });
    const two = ask('send_email', { ...TO, subject: 'two' });
    answer('allow-chat');
    expect(await two).toMatchObject({ decision: 'allow' });
    expect(tars.questions()).toEqual([]);
  });

  it('refuses at the delay, at a stop and at a quit, with a reason (13)', async () => {
    const late = ask('send_email', TO);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(await late).toMatchObject({ decision: 'deny', reason: expect.stringMatching(/Nobody answered.*10 minutes/) });
    const stopped = [ask('send_email', TO, { agent: 'two' }), ask('delete_file', TO, { agent: 'two' })];
    tars.agentEnded('two');
    for (const p of stopped) expect(await p).toMatchObject({ decision: 'deny', reason: expect.any(String) });
    const quit = ask('send_email', TO, { agent: 'three' });
    tars.close();
    expect(await quit).toMatchObject({ decision: 'deny', reason: expect.any(String) });
    expect(await ask('send_email', TO, { agent: 'four' })).toMatchObject({ decision: 'deny' });
  });

  it("refuses the same call again unasked until the agent's next turn (14)", async () => {
    void ask('send_email', TO);
    answer('deny');
    expect(await ask('send_email', TO)).toMatchObject({ decision: 'deny' });
    expect(await now(ask('send_email', { to: 'other@atlas.example' }, { id: 'x' }))).toBe('waiting');
    answer('allow-once');
    tars.turnStarted('one');
    expect(await now(ask('send_email', TO))).toBe('waiting');
  });

  it('joins a question asked again by its id, and gives its answer just after (15)', async () => {
    const first = ask('send_email', TO, { id: 'same' });
    const again = ask('send_email', TO, { id: 'same' });
    expect(tars.questions()).toHaveLength(1);
    answer('allow-once');
    expect(await first).toMatchObject({ decision: 'allow' });
    expect(await again).toMatchObject({ decision: 'allow' });
    expect(await ask('send_email', TO, { id: 'same' })).toMatchObject({ decision: 'allow' });
    expect(await now(ask('send_email', { to: 'other@atlas.example' }, { id: 'same' }))).toBe('waiting');
    answer('allow-once');
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(await now(ask('send_email', TO, { id: 'same' }))).toBe('waiting');
  });
});

describe('an answer', () => {
  it('names what was shown (16)', async () => {
    const one = ask('send_email', TO);
    const q = only();
    expect(tars.answer(q.id, 'allow-once', 'another')).toMatchObject({ ok: false, code: 'another-question' });
    expect(tars.answer(q.id, 'allow-once', undefined)).toMatchObject({ ok: false, code: 'another-question' });
    expect(tars.answer('gone', 'allow-once', q.print)).toMatchObject({ ok: false, code: 'no-question' });
    expect(await now(one)).toBe('waiting');
    expect(tars.answer(q.id, 'deny', undefined)).toEqual({ ok: true });
    expect(tars.answer(q.id, 'allow-once', q.print)).toMatchObject({ ok: false, code: 'no-question' });
  });

  it('is never an allow for what Tars could not show whole (16)', async () => {
    const one = ask('send_email', TO, { withheld: true });
    expect(only().answers).toEqual(['deny']);
    expect(answer('allow-once')).toMatchObject({ ok: false });
    answer('deny');
    expect(await one).toMatchObject({ decision: 'deny' });
  });

  it('is never read from a file that is not one Tars wrote (17)', async () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    for (const text of ['{', '[]', '{"hooks":1,"sends":{}}', '{"hooks":[{"print":"set-a","decision":"allow"}],"sends":[null]}']) {
      fs.writeFileSync(file, text);
      tars.close();
      tars = start();
      expect(await now(askHooks('one')), text).toBe('waiting');
      expect(tars.kept(), text).toEqual([]);
    }
  });

  it('is told without what the message says, and kept without it (17)', () => {
    policy = { sendAnswerLasts: 'always' };
    void ask('send_email', { ...TO, body: 'the numbers are 1234' });
    answer('allow-always');
    expect(told).toMatchObject([{ about: 'connector', agentIds: ['one'], decision: 'allow', by: 'person', tool: 'send_email', to: ['testers@atlas.example'] }]);
    expect(JSON.stringify(told)).not.toContain('1234');
    expect(fs.readFileSync(file, 'utf8')).not.toContain('1234');
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(changes).toBeGreaterThan(0);
  });
});
