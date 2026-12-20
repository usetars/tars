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
 * And for Grok's permission card (BAC-914, measured on grok 2.0.21 on 17/12), written before the code:
 * 18. at the delay, a Grok card is refused by Tars typing key 4, written to the register as decided (by the delay,
 *     delivered typed), the worker goes on to running, and the lead and the person are told (atTerminal false);
 * 19. the lead's allow types key 3 and carries no note; its deny types key 4 and comes back with the Grok note: the
 *     turn was cancelled, the reason did not reach it, send what to do instead with send_message.
 * 20. the lead's answer whose key does not land keeps the question held and the worker waiting, and never says Grok
 *     cancelled its turn; answering again retries the key, and only once typed does the note and the close follow.
 * 21. the delay's refusal whose key does not land keeps the question held and says nothing to the lead or person;
 *     its timer tries again, and only a refusal actually typed is written as decided and announced as cancelled.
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
  GROK_NO_NOTE,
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

describe('a question answered by a key typed at the CLI\'s dialog (grok, BAC-914)', () => {
  const grokTyped = (over: Record<string, unknown> = {}) => {
    const deliver = vi.fn(async (_d: 'allow' | 'deny') => ({ delivered: 'typed' as const }));
    void holdPermissionAsk(agents.get('w')!, {
      tool: 'grok', toolUseId: 'screen-grok-1', fields: { dialog: '┃  ›  Allow Edit to /work/a.txt?\n┃  3 (●) Yes\n┃  4 (○) No, reject' },
      waitingOn: { kind: 'permission', text: 'Allow Edit to /work/a.txt?' },
    }, () => {}, PERMISSION_HOLD_MS, 20_000, { cli: 'grok', answerVia: 'typed', screen: 'dialog', deliver, refuseAtDelay: true, ...over });
    return deliver;
  };

  it('18. the delay types key 4, writes it as decided, puts the worker back to running, and tells the lead and person', async () => {
    const told: Array<{ id: string; lead?: string; atTerminal: boolean }> = [];
    setPermissionNotices({ expired: (worker, lead, _subject, atTerminal) => told.push({ id: worker.id, lead: lead?.id, atTerminal: !!atTerminal }) });
    const deliver = grokTyped();
    await vi.advanceTimersByTimeAsync(PERMISSION_HOLD_MS + 1000);
    expect(deliver).toHaveBeenCalledWith('deny');
    await vi.advanceTimersByTimeAsync(0);
    expect(agents.get('w')!.status).toBe('running');
    expect(agents.get('w')!.permissionAsk).toBeUndefined();
    expect(told).toEqual([{ id: 'w', lead: 'lead', atTerminal: false }]);
    expect(decisionsOf()[0]).toMatchObject({ agentId: 'w', cli: 'grok', decision: 'deny', by: { kind: 'delay' }, delivered: 'typed' });
  });

  it('19. the lead\'s allow types key 3 and carries no note', async () => {
    const deliver = grokTyped();
    await vi.advanceTimersByTimeAsync(0);
    const yes = await answer('lead', { decision: 'allow', fingerprint: fp() });
    expect(yes).toEqual({ status: 200, body: { success: true } });
    expect(deliver).toHaveBeenCalledWith('allow');
    await vi.advanceTimersByTimeAsync(0);
    expect(decisionsOf()[0]).toMatchObject({ cli: 'grok', decision: 'allow', by: { kind: 'chef', id: 'lead' }, delivered: 'typed' });
  });

  it('19. the lead\'s deny types key 4 and says the turn was cancelled: send what to do instead', async () => {
    const deliver = grokTyped();
    await vi.advanceTimersByTimeAsync(0);
    const no = await answer('lead', { decision: 'deny', fingerprint: fp(), reason: 'not that file' });
    expect(no.status).toBe(200);
    expect(no.body).toEqual({ success: true, note: GROK_NO_NOTE });
    expect(GROK_NO_NOTE).toContain('Grok cancelled its turn');
    expect(GROK_NO_NOTE).toContain('send_message');
    expect(deliver).toHaveBeenCalledWith('deny');
  });

  it('19. the person\'s deny is typed, as the lead\'s, and written as typed', async () => {
    const deliver = grokTyped();
    await vi.advanceTimersByTimeAsync(0);
    expect(answerPermission('w', 'deny', 'the user')).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(deliver).toHaveBeenCalledWith('deny');
    expect(decisionsOf()[0]).toMatchObject({ cli: 'grok', by: { kind: 'person' }, decision: 'deny', delivered: 'typed' });
  });

  it('20. a lead deny whose key does not land keeps the question held, the worker waiting, and says nothing of cancellation', async () => {
    const deliver = vi.fn(async (_d: 'allow' | 'deny') => ({ delivered: 'not-delivered' as const, why: 'grok did not take 4' }));
    void holdPermissionAsk(agents.get('w')!, {
      tool: 'grok', toolUseId: 'screen-grok-1', fields: { dialog: '┃  ›  Allow Edit to /work/a.txt?\n┃  3 (●) Yes\n┃  4 (○) No, reject' },
      waitingOn: { kind: 'permission', text: 'Allow Edit to /work/a.txt?' },
    }, () => {}, PERMISSION_HOLD_MS, 20_000, { cli: 'grok', answerVia: 'typed', screen: 'dialog', deliver, refuseAtDelay: true });
    await vi.advanceTimersByTimeAsync(0);

    const no = await answer('lead', { decision: 'deny', fingerprint: fp(), reason: 'not that file' });

    expect(no.status).toBe(502);
    expect(no.body).toMatchObject({ code: 'not-delivered' });
    expect(JSON.stringify(no.body)).not.toContain('cancelled');
    expect(agents.get('w')!.status).toBe('waiting');
    expect(permissionQuestionOf('w')).toBeDefined();
    expect((await listed('lead')).body.questions).toHaveLength(1);
  });

  it('20. answering again after a failed key retries it, then closes and tells the lead Grok cancelled', async () => {
    const deliver = vi.fn()
      .mockResolvedValueOnce({ delivered: 'not-delivered' as const, why: 'grok did not take 4' })
      .mockResolvedValueOnce({ delivered: 'typed' as const });
    void holdPermissionAsk(agents.get('w')!, {
      tool: 'grok', toolUseId: 'screen-grok-1', fields: { dialog: '┃  ›  Allow Edit to /work/a.txt?\n┃  3 (●) Yes\n┃  4 (○) No, reject' },
      waitingOn: { kind: 'permission', text: 'Allow Edit to /work/a.txt?' },
    }, () => {}, PERMISSION_HOLD_MS, 20_000, { cli: 'grok', answerVia: 'typed', screen: 'dialog', deliver, refuseAtDelay: true });
    await vi.advanceTimersByTimeAsync(0);

    const first = await answer('lead', { decision: 'deny', fingerprint: fp(), reason: 'not that file' });
    expect(first.status).toBe(502);
    const second = await answer('lead', { decision: 'deny', fingerprint: fp(), reason: 'not that file' });

    expect(second).toEqual({ status: 200, body: { success: true, note: GROK_NO_NOTE } });
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(agents.get('w')!.status).toBe('running');
    expect(permissionQuestionOf('w')).toBeUndefined();
  });

  it('21. a delay refusal whose key does not land keeps the question held, announces nothing, and tries again', async () => {
    const told: Array<{ id: string; lead?: string; atTerminal: boolean }> = [];
    setPermissionNotices({ expired: (worker, lead, _subject, atTerminal) => told.push({ id: worker.id, lead: lead?.id, atTerminal: !!atTerminal }) });
    const deliver = vi.fn()
      .mockResolvedValueOnce({ delivered: 'not-delivered' as const, why: 'grok did not take 4' })
      .mockResolvedValueOnce({ delivered: 'typed' as const });
    void holdPermissionAsk(agents.get('w')!, {
      tool: 'grok', toolUseId: 'screen-grok-1', fields: { dialog: '┃  ›  Allow Edit to /work/a.txt?\n┃  3 (●) Yes\n┃  4 (○) No, reject' },
      waitingOn: { kind: 'permission', text: 'Allow Edit to /work/a.txt?' },
    }, () => {}, PERMISSION_HOLD_MS, 20_000, { cli: 'grok', answerVia: 'typed', screen: 'dialog', deliver, refuseAtDelay: true });
    await vi.advanceTimersByTimeAsync(PERMISSION_HOLD_MS + 1000);

    expect(deliver).toHaveBeenCalledTimes(1);
    expect(agents.get('w')!.status).toBe('waiting');
    expect(permissionQuestionOf('w')).toBeDefined();
    expect(told).toEqual([]);

    await vi.advanceTimersByTimeAsync(61_000);

    expect(deliver).toHaveBeenCalledTimes(2);
    expect(agents.get('w')!.status).toBe('running');
    expect(permissionQuestionOf('w')).toBeUndefined();
    expect(told).toEqual([{ id: 'w', lead: 'lead', atTerminal: false }]);
    expect(decisionsOf()[0]).toMatchObject({ cli: 'grok', decision: 'deny', by: { kind: 'delay' }, delivered: 'typed' });
  });
});
