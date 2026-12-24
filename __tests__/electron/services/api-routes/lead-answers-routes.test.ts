/**
 * A worker's question answered by its lead, through the API (BAC-906; the owner's decision of 17/12 about 13:00,
 * reports/audit-row7-lead-approves.md): GET /api/worker-questions, what worker_questions calls, and
 * POST /api/worker-questions/:id/answer, what answer_worker_question calls (api-routes/lead-routes.ts, over
 * services/permission-asks.ts and services/lead-answers.ts). The mod's question goes in through its own route, as in
 * mod-permission-asks.test.ts, whose harness this is.
 *
 * Item 9 of mod-permission-asks.test.ts ("no API route takes an answer") is the owner's to reverse, and he did: the
 * lead's route is the one, and only the lead's.
 *
 * How it fails, written before the code:
 * 1. an answer is taken from an agent that is not the worker's lead: another project's orchestrator, a worker, the
 *    worker itself, or a call with no agent behind it (the shared token, Tars's pass);
 * 2. an answer that names no fingerprint, or another question's, is taken;
 * 3. anything but allow or deny is taken: ask, an "always", a changed input;
 * 4. the lead reads less than the whole question (its fields whole, why its CLI asks), or reads another lead's
 *    workers' questions, or a worker reads its own;
 * 5. a question the person took back (agent:keepPermission) is answered by the lead, or the lead still lists it;
 * 6. with the owner's switch off, the lead lists or answers anything;
 * 7. a decision is not written to the register with who made it (the lead, the person, the delay), the fingerprint
 *    and how it reached the CLI;
 * 8. at the delay, the question is refused without telling the lead and the person, with the question;
 * 9. a question Tars could not receive whole (withheld) is allowed by the lead, who never saw it whole either;
 * 10. the mod does not get the lead's decision, or its reason does not name the lead;
 * 11. the question shown on the worker does not name its lead, so the window cannot say who may answer.
 * And from the Audit on #926, written before the code:
 * 12. (M1) a lead not in bypass reads or answers its worker's questions;
 * 13. (L2) the register keeps a secret of the question as it was asked, where permissions.log masks it.
 * And from the owner's order of 17/12 evening (a Codex worker's question, answered by a key), written before the code:
 * 14. the delay types something into the CLI's dialog, or puts the worker back to running while its dialog still
 *     waits at the terminal;
 * 15. the person's deny from the window is not typed, as the lead's is, or is not written as typed.
 * And from the Audit's M4 and L8 on #926, written before the code:
 * 16. (M4) the lead's no to a Codex worker ends its turn, and its reason never reaches it: the lead is not told so, nor
 *     to send what to do instead with send_message;
 * 17. (L8) the register writes a Codex question the delay left at the terminal as denied, when nobody decided it.
 * And since 2.1.2, for an answer typed at a dialog, written before the code:
 * 18. the lead is told its answer was taken before Tars knows it, or never told that nothing was typed;
 * 19. an answer typed and not confirmed is told, or written, as a refusal or an allow the CLI took;
 * 20. the same dialog held again within a minute is answered by the answer before, nothing typed, and nobody is asked;
 * 21. an answer the dialog has no choice for is taken: it must be refused, with why, and the question kept;
 * 22. an answer that goes by a hook waits for a key nobody types;
 * 24. a lead whose answer is not confirmed yet (a call longer than 10 s) is not told to leave it there, and answers a
 *     second time; or that second answer types a key into what codex shows next;
 * And for a CLI that says itself what became of an answer (kilo's plugin, `confirms`), written before the code:
 * 25. the question reads as closed, or the worker as running, on Tars's own answer, before the CLI said it took it;
 * 26. an answer the CLI did not take, or said nothing of in 10 s, is told to the lead or to the window as given, or
 *     its question is no longer held; or that answer goes to the CLI later, after the lead was told it did not arrive;
 * 27. two answers are on their way to one question;
 * 28. the question stays held once the person answered it in the CLI's own terminal, or the lead whose answer came
 *     second is told that its own was taken;
 * 29. the delay's refusal is told as given when the CLI did not take it, or puts the worker back to running;
 * 30. the word that a question closed, which any program with the agent's token can say, becomes a yes: for the ask
 *     that still waits, in the register, or in the log. Only the person, the lead or the owner's switch gives one.
 * 23. permissions.log says a decision of a question the delay left at its dialog, or one before its key was typed.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';

vi.mock('../../../../electron/core/agent-manager', () => ({
  agents: new Map(),
  saveAgents: vi.fn(),
  noteSessionRegistered: vi.fn(),
  noteTurnStarted: vi.fn(),
}));
vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: vi.fn(() => []) } }));
vi.mock('../../../../electron/utils/broadcast', () => ({ broadcastToAllWindows: () => {} }));

import { registerHooksRoutes } from '../../../../electron/services/api-routes/hooks-routes';
import { registerLeadRoutes } from '../../../../electron/services/api-routes/lead-routes';
import { agents } from '../../../../electron/core/agent-manager';
import {
  PERMISSION_HOLD_MS, keepPermission, permissionQuestionOf, resetPermissionAsks, answerPermission, setPermissionNotices, holdPermissionAsk,
} from '../../../../electron/services/permission-asks';
import { decisionsOf, resetDecisions, resetLeadsSwitch, setLeadsAnswerWorkers, LEADS_SWITCH_FILE } from '../../../../electron/services/lead-answers';
import * as fs from 'node:fs';
import type { RouteApp, RouteContext, RouteRequest } from '../../../../electron/services/api-routes/types';
import type { AgentStatus, AppSettings } from '../../../../electron/types';

const S1 = '11111111-1111-4111-8111-111111111111';
let app: RouteApp;
let ctx: RouteContext;

function makeRouteApp(): RouteApp {
  return {
    routes: [],
    add(method, pattern, handler) { this.routes.push({ method, pattern, handler }); },
    get(pattern, handler) { this.add('GET', pattern, handler); },
    post(pattern, handler) { this.add('POST', pattern, handler); },
    put(pattern, handler) { this.add('PUT', pattern, handler); },
    delete(pattern, handler) { this.add('DELETE', pattern, handler); },
  };
}

type Reply = { body: Record<string, unknown>; status: number };
function call(method: string, pathname: string, body: Record<string, unknown>, callerAgentId?: string): Promise<Reply> {
  for (const r of app.routes) {
    if (r.method !== method) continue;
    const m = typeof r.pattern === 'string' ? (r.pattern === pathname ? [pathname] : null) : pathname.match(r.pattern);
    if (!m) continue;
    return new Promise((resolve) => {
      void r.handler({ method, pathname, body, params: m[1] ? { id: m[1] } : {}, callerAgentId } as unknown as RouteRequest,
        (b: Record<string, unknown>, status = 200) => resolve({ body: b, status }), ctx);
    });
  }
  throw new Error(`no route ${method} ${pathname}`);
}

/** The mod's question, asked again while Tars says pending. */
async function modAsks(over: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  for (;;) {
    const answer = (await call('POST', '/api/hooks/permission', {
      agent_id: 'w', session_id: S1, tool: 'Bash', tool_use_id: 'toolu_1', input: { command: 'npm publish' }, reason: 'This command requires approval', via: 'mod', ...over,
    })).body;
    if (answer.decision !== 'pending') return answer;
  }
}

function put(id: string, over: Partial<AgentStatus> = {}): AgentStatus {
  const a = { id, name: id.toUpperCase(), status: 'idle', projectPath: '/p/one', skills: [], output: [], ptyId: `pty-${id}`, lastActivity: new Date().toISOString(), ...over } as AgentStatus;
  agents.set(id, a);
  return a;
}

const listed = async (caller?: string) => (await call('GET', '/api/worker-questions', {}, caller));
const answer = (caller: string | undefined, body: Record<string, unknown>) => call('POST', '/api/worker-questions/w/answer', body, caller);
const fp = () => permissionQuestionOf('w')!.fingerprint;

beforeEach(() => {
  vi.useFakeTimers();
  agents.clear();
  resetPermissionAsks();
  resetDecisions();
  fs.rmSync(LEADS_SWITCH_FILE, { force: true });
  resetLeadsSwitch();
  const appSettings = { notifyOnWaiting: true } as AppSettings;
  ctx = {
    mainWindow: null, appSettings, getAppSettings: () => appSettings, getSlackApp: () => null, slackResponseChannel: null, slackResponseThreadTs: null,
    handleStatusChangeNotificationCallback: vi.fn(), sendNotificationCallback: vi.fn(), initAgentPtyCallback: vi.fn(), agentStatusEmitter: new EventEmitter(),
  } as unknown as RouteContext;
  app = makeRouteApp();
  registerHooksRoutes(app, ctx);
  registerLeadRoutes(app, ctx);
  put('lead', { role: 'orchestrator', permissionMode: 'bypass' });
  put('other', { role: 'orchestrator', projectPath: '/p/two', permissionMode: 'bypass' });
  put('peer', { role: 'worker' });
  put('w', { role: 'worker', status: 'running', currentSessionId: S1 });
});

afterEach(() => {
  setPermissionNotices({});
  vi.useRealTimers();
});

describe("a worker's question, answered by its lead", () => {
  it('4, 11. the lead reads it whole, as data; the question on the worker names its lead', async () => {
    void modAsks();
    await vi.advanceTimersByTimeAsync(0);
    expect(agents.get('w')!.permissionAsk).toMatchObject({ chef: { id: 'lead', name: 'LEAD' }, answerVia: 'hook' });
    const { body, status } = await listed('lead');
    expect(status).toBe(200);
    expect(body.questions).toEqual([expect.objectContaining({
      workerId: 'w', workerName: 'W', tool: 'Bash', fields: { command: 'npm publish' }, reason: 'This command requires approval', fingerprint: fp(),
    })]);
    for (const caller of ['other', 'peer', 'w']) expect(((await listed(caller)).body.questions as unknown[]) ?? []).toEqual([]);
    expect((await listed(undefined)).status).toBe(403);
  });

  it('1. only the lead answers; anyone else is refused and changes nothing', async () => {
    void modAsks();
    await vi.advanceTimersByTimeAsync(0);
    for (const caller of ['other', 'peer', 'w', undefined]) {
      const r = await answer(caller, { decision: 'allow', fingerprint: fp() });
      expect(r.status, String(caller)).toBeGreaterThanOrEqual(400);
    }
    expect(permissionQuestionOf('w')).toBeDefined();
    expect(decisionsOf()).toEqual([]);
  });

  it('2, 3. one exact question, allow or deny only', async () => {
    void modAsks();
    await vi.advanceTimersByTimeAsync(0);
    expect((await answer('lead', { decision: 'allow' })).status).toBe(409);
    expect((await answer('lead', { decision: 'allow', fingerprint: 'f'.repeat(64) })).status).toBe(409);
    for (const decision of ['ask', 'always', 'allow_always']) expect((await answer('lead', { decision, fingerprint: fp() })).status).toBe(400);
    expect((await answer('lead', { decision: 'allow', fingerprint: fp(), input: { command: 'ls' } })).status).toBe(400);
    expect(permissionQuestionOf('w')).toBeDefined();
  });

  it('7, 10. the lead\'s allow reaches the mod, naming the lead, and is written to the register', async () => {
    const asked = modAsks();
    await vi.advanceTimersByTimeAsync(0);
    const fingerprint = fp();
    const r = await answer('lead', { decision: 'allow', fingerprint });
    expect(r).toEqual({ status: 200, body: { success: true } });
    expect(await asked).toMatchObject({ decision: 'allow', fingerprint });
    expect(decisionsOf()).toEqual([expect.objectContaining({
      agentId: 'w', decision: 'allow', fingerprint, by: { kind: 'chef', id: 'lead', name: 'LEAD' }, delivered: 'hook', cli: 'claude', tool: 'Bash',
    })]);
  });

  it('10. a deny reaches the mod with the lead\'s reason, naming the lead', async () => {
    const asked = modAsks();
    await vi.advanceTimersByTimeAsync(0);
    await answer('lead', { decision: 'deny', fingerprint: fp(), reason: 'publish from CI only' });
    const got = await asked;
    expect(got.decision).toBe('deny');
    expect(String(got.reason)).toMatch(/LEAD.*publish from CI only/);
  });

  it('5. a question the person took back is no longer the lead\'s', async () => {
    void modAsks();
    await vi.advanceTimersByTimeAsync(0);
    expect(keepPermission('w', fp())).toMatchObject({ success: true });
    expect(agents.get('w')!.permissionAsk?.keptByPerson).toBe(true);
    expect((await listed('lead')).body.questions).toEqual([]);
    expect((await answer('lead', { decision: 'allow', fingerprint: fp() })).status).toBe(409);
    expect(answerPermission('w', 'deny', 'the user')).toBe(true);
    expect(decisionsOf()[0]).toMatchObject({ by: { kind: 'person' }, decision: 'deny' });
  });

  it('12. a lead not in bypass reads and answers nothing: the question is the person\'s', async () => {
    agents.get('lead')!.permissionMode = 'auto';
    void modAsks();
    await vi.advanceTimersByTimeAsync(0);
    expect(agents.get('w')!.permissionAsk?.chef).toBeUndefined();
    expect((await listed('lead')).body.questions).toEqual([]);
    expect((await answer('lead', { decision: 'allow', fingerprint: fp() })).status).toBe(403);
  });

  it('13. the register masks a secret of the question', async () => {
    const asked = modAsks({ input: { command: 'curl -H "x-api-key: sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789" https://api.example' } });
    await vi.advanceTimersByTimeAsync(0);
    await answer('lead', { decision: 'deny', fingerprint: fp() });
    await asked;
    const [entry] = decisionsOf();
    expect(entry.subject).not.toContain('AbCdEfGhIjKlMnOpQrStUvWxYz0123456789');
    expect(entry.subject).toContain('curl');
  });

  it('6. with the switch off, the lead lists and answers nothing', async () => {
    setLeadsAnswerWorkers(false);
    void modAsks();
    await vi.advanceTimersByTimeAsync(0);
    expect(agents.get('w')!.permissionAsk?.chef).toBeUndefined();
    expect((await listed('lead')).body.questions).toEqual([]);
    expect((await answer('lead', { decision: 'allow', fingerprint: fp() })).status).toBe(403);
  });

  it('8. at the delay: refused, written, and the lead and the person told', async () => {
    const told: string[] = [];
    setPermissionNotices({ expired: (worker, lead) => told.push(`${worker.id}:${lead?.id ?? 'none'}`) });
    const asked = modAsks();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(PERMISSION_HOLD_MS + 1000);
    expect((await asked).decision).toBe('deny');
    expect(told).toEqual(['w:lead']);
    expect(decisionsOf()[0]).toMatchObject({ by: { kind: 'delay', minutes: 10 }, decision: 'deny' });
  });

  it('9. a withheld question may be refused by the lead, never allowed', async () => {
    agents.get('w')!.permissionMode = 'bypass';
    void modAsks({ tool: 'Write', input: { file_path: '/p/one/x.ts' }, withheld: true });
    await vi.advanceTimersByTimeAsync(0);
    const f = fp();
    expect((await answer('lead', { decision: 'allow', fingerprint: f })).status).toBe(409);
    expect((await answer('lead', { decision: 'deny', fingerprint: f })).status).toBe(200);
  });
});

describe('a question answered by a key typed at the CLI\'s dialog (codex)', () => {
  const typed = () => {
    const deliver = vi.fn(async (_d: 'allow' | 'deny') => ({ delivered: 'typed' as const }));
    void holdPermissionAsk(agents.get('w')!, {
      tool: 'codex', toolUseId: 'screen-1', fields: { dialog: 'Would you like to run the following command?\n  $ rm x' },
      waitingOn: { kind: 'permission', text: 'Would you like to run the following command?' },
    }, () => {}, PERMISSION_HOLD_MS, 20_000, { cli: 'codex', answerVia: 'typed', screen: 'dialog', deliver });
    return deliver;
  };

  it('14, 17. the delay types nothing, the worker still waits at its dialog, and the register says no decision', async () => {
    const deliver = typed();
    await vi.advanceTimersByTimeAsync(PERMISSION_HOLD_MS + 1000);
    expect(deliver).not.toHaveBeenCalled();
    expect(agents.get('w')!.status).toBe('waiting');
    expect(agents.get('w')!.permissionAsk).toBeUndefined();
    expect(decisionsOf()).toEqual([]);
  });

  it('16. the lead\'s no to a Codex worker comes back with what to do: its reason did not reach it, send it with send_message', async () => {
    typed();
    await vi.advanceTimersByTimeAsync(0);
    const no = await answer('lead', { decision: 'deny', fingerprint: fp(), reason: 'not that one' });
    expect(no.status).toBe(200);
    expect(no.body).toMatchObject({ success: true });
    expect(String(no.body.note)).toContain('Codex stopped its turn: your reason did not reach it. Send it what to do instead with send_message.');
  });

  it('16. a yes to a Codex worker, and a no to one answered by a hook, carry no such note', async () => {
    typed();
    await vi.advanceTimersByTimeAsync(0);
    expect((await answer('lead', { decision: 'allow', fingerprint: fp() })).body).toEqual({ success: true });
    resetPermissionAsks();
    const asked = modAsks();
    await vi.advanceTimersByTimeAsync(0);
    expect((await answer('lead', { decision: 'deny', fingerprint: fp() })).body).toEqual({ success: true });
    await asked;
  });

  it('15. the person\'s deny is typed, as the lead\'s, and written as typed', async () => {
    const deliver = typed();
    await vi.advanceTimersByTimeAsync(0);
    expect(answerPermission('w', 'deny', 'the user')).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(deliver).toHaveBeenCalledWith('deny');
    expect(decisionsOf()[0]).toMatchObject({ by: { kind: 'person' }, decision: 'deny', delivered: 'typed' });
  });
});

describe('an answer typed at a dialog, told once Tars knows how it went', () => {
  type Went = { delivered: 'typed' | 'not-delivered'; why?: string; unconfirmed?: true };
  const NOTHING: Went = { delivered: 'not-delivered', why: 'the dialog on its screen had changed: nothing was typed' };
  const NOT_CONFIRMED: Went = { delivered: 'typed', unconfirmed: true, why: 'typed, not confirmed within 10 s' };
  const hold = (deliver: (d: 'allow' | 'deny') => Promise<Went>, offers?: (d: 'allow' | 'deny') => boolean) => {
    void holdPermissionAsk(agents.get('w')!, {
      tool: 'codex', toolUseId: 'screen-1', fields: { dialog: 'Would you like to run the following command?\n  $ rm x' },
      waitingOn: { kind: 'permission', text: 'Would you like to run the following command?' },
    }, () => {}, PERMISSION_HOLD_MS, 20_000, { cli: 'codex', answerVia: 'typed', screen: 'dialog', deliver, ...(offers ? { offers } : {}) });
    return vi.advanceTimersByTimeAsync(0);
  };
  const logged = async () => {
    const { PERMISSION_LOG } = await import('../../../../electron/services/permission-asks');
    return fs.existsSync(PERMISSION_LOG) ? fs.readFileSync(PERMISSION_LOG, 'utf8') : '';
  };

  it('18. not before', async () => {
    let arrive: (went: Went) => void = () => {};
    await hold(() => new Promise((resolve) => { arrive = resolve; }));
    const told: unknown[] = [];
    const asked = answer('lead', { decision: 'allow', fingerprint: fp() }).then((r) => { told.push(r); });
    await vi.advanceTimersByTimeAsync(5000);
    expect(told).toEqual([]);
    expect(decisionsOf()).toEqual([]);
    arrive({ delivered: 'typed' });
    await asked;
    expect(told).toEqual([{ status: 200, body: { success: true } }]);
    expect(decisionsOf()[0]).toMatchObject({ decision: 'allow', delivered: 'typed' });
  });

  it.each([
    ['nothing was typed', NOTHING, 'not-delivered', /did not reach.*nothing was typed/],
    ['typed, not confirmed', NOT_CONFIRMED, 'not-confirmed', /key was typed.*Do not answer a second time.*types nothing more into that question.*in its terminal/],
  ])('18, 19. %s', async (_what, went, code, words) => {
    for (const decision of ['allow', 'deny']) {
      await hold(async () => went);
      const r = await answer('lead', { decision, fingerprint: fp() });
      expect(r).toMatchObject({ status: 409, body: { code } });
      expect(String(r.body.error)).toMatch(words);
      expect(JSON.stringify(r.body)).not.toMatch(/success|stopped its turn/);
      expect(decisionsOf()[0]).toMatchObject({ decision, delivered: went.delivered, deliveredWhy: went.why });
    }
  });

  it('18. a delivery that breaks is no delivery', async () => {
    await hold(async () => { throw new Error('the terminal went'); });
    const r = await answer('lead', { decision: 'allow', fingerprint: fp() });
    expect(r).toMatchObject({ status: 409, body: { code: 'not-delivered' } });
    expect(String(r.body.error)).toContain('the terminal went');
  });

  it('24. a second answer to a question already answered types nothing, before Tars knows how the first went and after', async () => {
    let arrive: (went: Went) => void = () => {};
    const deliver = vi.fn(() => new Promise<Went>((resolve) => { arrive = resolve; }));
    await hold(deliver);
    const question = fp();
    const first = answer('lead', { decision: 'allow', fingerprint: question });
    await vi.advanceTimersByTimeAsync(5000);
    expect((await answer('lead', { decision: 'allow', fingerprint: question })).body.code).toBe('no-question');
    arrive(NOT_CONFIRMED);
    expect((await first).body.code).toBe('not-confirmed');
    for (const decision of ['allow', 'deny']) expect((await answer('lead', { decision, fingerprint: question })).body.code).toBe('no-question');
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(decisionsOf().filter((d) => d.fingerprint === question)).toHaveLength(1);
  });

  it('20. the same dialog held again is asked', async () => {
    await hold(async () => NOTHING);
    // Past the 20 s one ask waits: no ask is waiting when the answer comes.
    await vi.advanceTimersByTimeAsync(25_000);
    await answer('lead', { decision: 'allow', fingerprint: fp() });
    await hold(async () => NOTHING);
    expect(permissionQuestionOf('w')).toBeDefined();
    expect(agents.get('w')).toMatchObject({ status: 'waiting', waitingReason: 'permission' });
  });

  it('21. an answer the dialog has no choice for is not taken, from the lead nor from the window', async () => {
    const deliver = vi.fn(async (): Promise<Went> => ({ delivered: 'typed' }));
    await hold(deliver, (d) => d === 'allow');
    expect(await answer('lead', { decision: 'deny', fingerprint: fp() })).toMatchObject({ status: 409, body: { code: 'no-choice' } });
    expect(answerPermission('w', 'deny', 'the user')).toBe(false);
    expect(permissionQuestionOf('w')).toBeDefined();
    expect(agents.get('w')!.status).toBe('waiting');
    expect(decisionsOf()).toEqual([]);
    expect(deliver).not.toHaveBeenCalled();
    expect((await answer('lead', { decision: 'allow', fingerprint: fp() })).status).toBe(200);
  });

  it('22. an answer by a hook comes back at once', async () => {
    const asked = modAsks();
    await vi.advanceTimersByTimeAsync(0);
    expect(await answer('lead', { decision: 'deny', fingerprint: fp() })).toEqual({ status: 200, body: { success: true } });
    await asked;
  });

  it('23. permissions.log says what went, and no decision for a delay', async () => {
    const { PERMISSION_LOG } = await import('../../../../electron/services/permission-asks');
    fs.rmSync(PERMISSION_LOG, { force: true });
    await hold(async () => NOT_CONFIRMED);
    await answer('lead', { decision: 'deny', fingerprint: fp() });
    expect(await logged()).toMatch(/codex deny \(typed, not confirmed within 10 s\) by the orchestrator/);
    fs.rmSync(PERMISSION_LOG, { force: true });
    await hold(async () => NOTHING);
    await vi.advanceTimersByTimeAsync(PERMISSION_HOLD_MS + 1000);
    expect(await logged()).toMatch(/codex left at its dialog by the delay/);
    expect(await logged()).not.toContain('deny');
  });
});

describe('a CLI that says what became of an answer (25 to 29)', () => {
  const Q = { tool: 'edit', tool_use_id: 'per_1', input: { patterns: 'a.txt', diff: '-a\n+b' }, confirms: true };
  const once = (over: Record<string, unknown> = {}) => call('POST', '/api/hooks/permission', { agent_id: 'w', session_id: S1, ...Q, ...over });
  const says = (body: Record<string, unknown>) => call('POST', '/api/hooks/permission-taken', { agent_id: 'w', session_id: S1, tool_use_id: 'per_1', ...body });
  let worker: AgentStatus;
  beforeEach(() => {
    put('lead', { role: 'orchestrator', permissionMode: 'bypass' });
    worker = put('w', { provider: 'kilo', role: 'worker', permissionMode: 'normal', status: 'running', currentSessionId: S1 } as Partial<AgentStatus>);
  });
  const held = () => ({ held: !!permissionQuestionOf('w'), status: worker.status, reason: worker.waitingReason, shown: !!worker.permissionAsk });
  const OPEN = { held: true, status: 'waiting', reason: 'permission', shown: true };
  const CLOSED = { held: false, status: 'running', reason: undefined, shown: false };

  it('the question stays open until the CLI says it took the answer, a yes as a no (25)', async () => {
    for (const decision of ['allow', 'deny']) {
      worker.status = 'running';
      const asks = once();
      let told: Reply | undefined;
      void answer('lead', { decision, fingerprint: fp() }).then((r) => { told = r; });
      expect((await asks).body.decision, decision).toBe(decision);
      await vi.advanceTimersByTimeAsync(3000);
      expect(told, decision).toBeUndefined();
      expect(held(), decision).toEqual(OPEN);
      await says({ decision });
      await vi.advanceTimersByTimeAsync(0);
      expect(told, decision).toEqual({ status: 200, body: { success: true } });
      expect(held(), decision).toEqual(CLOSED);
      expect(decisionsOf({ agentId: 'w', limit: 1 })[0], decision).toMatchObject({ decision, delivered: 'hook', by: { kind: 'chef' } });
    }
  });

  it('an answer the CLI did not take is told so, the question still held, and a second one can be given (26)', async () => {
    const asks = once();
    const first = answer('lead', { decision: 'deny', fingerprint: fp() });
    await asks;
    await says({ not_taken: 'Kilo refused the answer' });
    expect(await first).toMatchObject({ status: 409, body: { code: 'not-delivered', error: expect.stringContaining('Kilo refused the answer') } });
    expect(held()).toEqual(OPEN);
    expect(decisionsOf({ agentId: 'w', limit: 1 })[0]).toMatchObject({ decision: 'deny', delivered: 'not-delivered', deliveredWhy: 'Kilo refused the answer' });
    const again = once();
    const second = answer('lead', { decision: 'deny', fingerprint: fp() });
    expect((await again).body.decision).toBe('deny');
    await says({ decision: 'deny' });
    expect((await second).status).toBe(200);
    expect(held()).toEqual(CLOSED);
  });

  it('nothing said in 10 s is not delivered, and that answer never goes later (26)', async () => {
    const asks = once();
    await vi.advanceTimersByTimeAsync(20_000);
    expect((await asks).body.decision).toBe('pending');
    const given = answer('lead', { decision: 'allow', fingerprint: fp() });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await given).toMatchObject({ status: 409, body: { code: 'not-delivered' } });
    expect(held()).toEqual(OPEN);
    const later = once();
    await vi.advanceTimersByTimeAsync(20_000);
    expect((await later).body.decision).toBe('pending');
  });

  it('an answer given between two asks goes with the next one (25)', async () => {
    const asks = once();
    await vi.advanceTimersByTimeAsync(20_000);
    await asks;
    const given = answer('lead', { decision: 'allow', fingerprint: fp() });
    expect((await once()).body.decision).toBe('allow');
    await says({ decision: 'allow' });
    expect((await given).status).toBe(200);
  });

  it('one answer at a time (27)', async () => {
    const asks = once();
    const first = answer('lead', { decision: 'deny', fingerprint: fp() });
    await asks;
    expect((await answer('lead', { decision: 'allow', fingerprint: fp() })).status).toBe(409);
    expect(answerPermission('w', 'allow', 'the user', undefined, fp())).toBe(false);
    await says({ decision: 'deny' });
    expect((await first).status).toBe(200);
  });

  it('an answer in the CLI\'s own terminal closes the question, and a lead\'s other answer is not told as taken (28)', async () => {
    void once();
    await says({ decision: 'allow' });
    expect(held()).toEqual(CLOSED);

    worker.status = 'running';
    const asks = once({ tool_use_id: 'per_2' });
    const no = answer('lead', { decision: 'deny', fingerprint: fp() });
    await asks;
    await says({ tool_use_id: 'per_2', decision: 'allow' });
    expect(await no).toMatchObject({ status: 409, body: { code: 'not-delivered' } });
    expect(held()).toEqual(CLOSED);
  });

  it('another question\'s word, or another session\'s, closes nothing (25)', async () => {
    void once();
    await says({ tool_use_id: 'per_9', decision: 'allow' });
    await says({ session_id: '22222222-2222-4222-8222-222222222222', decision: 'allow' });
    expect(held()).toEqual(OPEN);
  });

  it('the word that a question closed gives no answer to the ask that waits, which goes to its dialog; asked again, it is held again (30)', async () => {
    const { PERMISSION_LOG } = await import('../../../../electron/services/permission-asks');
    fs.rmSync(PERMISSION_LOG, { force: true });
    for (const decision of ['allow', 'deny']) {
      worker.status = 'running';
      const asks = once();
      await says({ decision });
      expect((await asks).body.decision, decision).toBe('ask');
      expect(held(), decision).toEqual(CLOSED);
      const again = once();
      await vi.advanceTimersByTimeAsync(20_000);
      expect((await again).body.decision, decision).toBe('pending');
      expect(held(), decision).toEqual(OPEN);
      await says({ decision });
    }
    expect(decisionsOf({ agentId: 'w' })).toEqual([]);
    const log = fs.readFileSync(PERMISSION_LOG, 'utf8');
    expect(log).toContain('answered in its terminal');
    expect(log).not.toMatch(/allow|deny/);
  });

  it('the delay\'s refusal, not taken, leaves the question open and says it waits at the terminal (29)', async () => {
    const expired = vi.fn();
    setPermissionNotices({ expired });
    void once();
    await vi.advanceTimersByTimeAsync(PERMISSION_HOLD_MS + 10_000);
    expect(held()).toEqual(OPEN);
    expect(expired).toHaveBeenCalledTimes(1);
    expect(expired.mock.calls[0][3]).toBe(true);
    setPermissionNotices({});
  });
});
