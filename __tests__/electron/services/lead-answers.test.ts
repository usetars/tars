/**
 * A worker's question answered by its lead (BAC-906, line 7 of the 2.1.0 matrix; the owner's decision of 17/12 about
 * 13:00, "tout, quel que soit le cli ou le modèle"; reports/audit-row7-lead-approves.md): the owner's switch, who the
 * lead is, and the register of every decision (electron/services/lead-answers.ts).
 *
 * How it fails, written before the code:
 * The switch, leadsAnswerWorkers, in ~/.tars-private/owner-switches.json:
 * 1. it is off by default, when the owner wants it on;
 * 2. it is read from ~/.tars/app-settings.json, which every agent is handed and can write;
 * 3. a write of the file by anyone but the window while Tars runs (a bypass agent's) turns it on for this run: it is
 *    read at Tars's start, then held, and only the window's channel changes it, at once;
 * 4. the window's channel takes anything but true or false, or a write loses the file's other switch
 *    (chromeActsWithoutAsking), or Chrome's own write loses this one;
 * 5. a file that cannot be read turns it off, or throws.
 * The lead (condition 2 of the Audit):
 * 6. an agent of another project answers, or one with no orchestrator's powers, the worker itself included;
 * 7. whoever handed the task answers without an orchestrator's powers in the worker's project (two workers would
 *    hand each other tasks and allow each other's questions);
 * 8. the project's orchestrator is not a lead when the task came from someone else;
 * 9. a lead is named while the switch is off.
 * And from the Audit's M1 on #926 (the orchestrator's decision of 17/12, 13:00), written before the code:
 * 15. a lead that is not in bypass answers: it would allow for its workers, one call at a time, what its own mode does
 *     not let it do. Its worker's questions go to the person.
 * The register:
 * 10. a decision is not written, or is written without who, what, the fingerprint or whether it reached the CLI;
 * 11. it is kept where agents are handed it (~/.tars), so that a worker could write a decision nobody made;
 * 12. it is read oldest first, or one agent's read gives another's, or a limit is not kept;
 * 13. a line that is not a decision (a torn write) breaks the read;
 * 14. the window is not told of a new decision.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  LEADS_SWITCH_FILE, DECISIONS_FILE, leadsAnswerWorkers, setLeadsAnswerWorkers, resetLeadsSwitch, registerLeadsSwitchHandlers,
  leadsOf, chefOf, mayAnswer, recordDecision, decisionsOf, onDecision, resetDecisions,
} from '../../../electron/services/lead-answers';
import { setChromeActsWithoutAsking, resetChromeSwitch } from '../../../electron/services/chrome-without-asking';
import { APP_SETTINGS_FILE, PRIVATE_DIR, DATA_DIR } from '../../../electron/constants';
import type { AgentStatus } from '../../../electron/types';

const writeByHand = (file: string, body: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, body); };
const agent = (id: string, over: Partial<AgentStatus> = {}): AgentStatus => ({
  id, name: id.toUpperCase(), status: 'idle', projectPath: '/p/one', skills: [], output: [], lastActivity: '2026-12-17T00:00:00.000Z', ...over,
} as AgentStatus);

beforeEach(() => {
  fs.rmSync(LEADS_SWITCH_FILE, { force: true });
  fs.rmSync(APP_SETTINGS_FILE, { force: true });
  resetLeadsSwitch();
  resetChromeSwitch();
  resetDecisions();
});

describe("the owner's switch", () => {
  it('1. is on with no file, and lives in ~/.tars-private', () => {
    expect(leadsAnswerWorkers()).toBe(true);
    expect(LEADS_SWITCH_FILE.startsWith(PRIVATE_DIR + path.sep)).toBe(true);
  });

  it('2. a key in app-settings.json turns nothing off', () => {
    writeByHand(APP_SETTINGS_FILE, JSON.stringify({ leadsAnswerWorkers: false }));
    resetLeadsSwitch();
    expect(leadsAnswerWorkers()).toBe(true);
  });

  it('3. a hand write while Tars runs changes nothing until the next start; the window changes it at once', () => {
    expect(setLeadsAnswerWorkers(false)).toEqual({ success: true, on: false });
    expect(leadsAnswerWorkers()).toBe(false);
    writeByHand(LEADS_SWITCH_FILE, JSON.stringify({ leadsAnswerWorkers: true }));
    expect(leadsAnswerWorkers()).toBe(false);
    resetLeadsSwitch();
    expect(leadsAnswerWorkers()).toBe(true);
    expect(setLeadsAnswerWorkers(false).on).toBe(false);
    resetLeadsSwitch();
    expect(leadsAnswerWorkers()).toBe(false);
  });

  it('4. takes true or false only, and keeps the other switch of the file, both ways', () => {
    expect(setLeadsAnswerWorkers('false' as never)).toMatchObject({ success: false, on: true });
    expect(setChromeActsWithoutAsking(true)).toMatchObject({ success: true });
    expect(setLeadsAnswerWorkers(false)).toMatchObject({ success: true, on: false });
    expect(JSON.parse(fs.readFileSync(LEADS_SWITCH_FILE, 'utf8'))).toEqual({ chromeActsWithoutAsking: true, leadsAnswerWorkers: false });
    expect(setChromeActsWithoutAsking(false)).toMatchObject({ success: true });
    expect(JSON.parse(fs.readFileSync(LEADS_SWITCH_FILE, 'utf8'))).toEqual({ chromeActsWithoutAsking: false, leadsAnswerWorkers: false });
  });

  it('4. the window reads and sets it through its own channel', async () => {
    const handlers = new Map<string, (e: unknown, ...a: unknown[]) => unknown>();
    registerLeadsSwitchHandlers({ handle: (c, l) => { handlers.set(c, l); } });
    expect(await handlers.get('leadsAnswerWorkers:get')!(null)).toEqual({ on: true });
    expect(await handlers.get('leadsAnswerWorkers:set')!(null, false)).toEqual({ success: true, on: false });
  });

  it('5. a file that cannot be read keeps it on, and nothing throws', () => {
    writeByHand(LEADS_SWITCH_FILE, '{not json');
    expect(() => resetLeadsSwitch()).not.toThrow();
    expect(leadsAnswerWorkers()).toBe(true);
    writeByHand(LEADS_SWITCH_FILE, JSON.stringify({ leadsAnswerWorkers: 'no' }));
    resetLeadsSwitch();
    expect(leadsAnswerWorkers()).toBe(true);
  });
});

describe("a worker's lead", () => {
  const lead = agent('lead', { role: 'orchestrator', permissionMode: 'bypass' });
  const runner = agent('runner', { role: 'worker', kind: 'chat', permissionMode: 'bypass' } as Partial<AgentStatus>);
  const peer = agent('peer', { role: 'worker', permissionMode: 'bypass' });
  const other = agent('other', { role: 'orchestrator', projectPath: '/p/two', permissionMode: 'bypass' });

  it("6, 8. the project's orchestrator, never another project's, never a worker, never the worker itself", () => {
    const worker = agent('w', { role: 'worker' });
    const fleet = [lead, peer, other, worker];
    expect(leadsOf(worker, fleet).map((a) => a.id)).toEqual(['lead']);
    expect(mayAnswer('lead', worker, fleet)).toBe(true);
    for (const id of ['other', 'peer', 'w', 'nobody']) expect(mayAnswer(id, worker, fleet)).toBe(false);
    expect(chefOf(worker, fleet)).toEqual({ id: 'lead', name: 'LEAD' });
  });

  it('7. whoever handed the task, with an orchestrator\'s powers in that project; not a worker who handed it', () => {
    const fromRunner = agent('w', { requestedBy: { agentId: 'runner', ptyId: 'x' } } as Partial<AgentStatus>);
    expect(leadsOf(fromRunner, [lead, runner, fromRunner]).map((a) => a.id).sort()).toEqual(['lead', 'runner']);
    expect(chefOf(fromRunner, [lead, runner, fromRunner])).toEqual({ id: 'runner', name: 'RUNNER' });
    const fromPeer = agent('w', { requestedBy: { agentId: 'peer', ptyId: 'x' } } as Partial<AgentStatus>);
    expect(mayAnswer('peer', fromPeer, [lead, peer, fromPeer])).toBe(false);
    expect(chefOf(fromPeer, [lead, peer, fromPeer])).toEqual({ id: 'lead', name: 'LEAD' });
    const fromOther = agent('w', { requestedBy: { agentId: 'other', ptyId: 'x' } } as Partial<AgentStatus>);
    expect(mayAnswer('other', fromOther, [lead, other, fromOther])).toBe(false);
  });

  it('6. a project with no orchestrator and no qualified asker has no lead: only the person answers', () => {
    const worker = agent('w');
    expect(leadsOf(worker, [peer, worker])).toEqual([]);
    expect(chefOf(worker, [peer, worker])).toBeUndefined();
  });

  it('15. a lead not in bypass answers nothing: its worker\'s questions are the person\'s', () => {
    const worker = agent('w', { requestedBy: { agentId: 'runner', ptyId: 'x' } } as Partial<AgentStatus>);
    for (const mode of ['auto', 'normal', 'plan', undefined] as const) {
      const narrow = agent('lead', { role: 'orchestrator', permissionMode: mode });
      const narrowRunner = agent('runner', { role: 'worker', kind: 'chat', permissionMode: mode } as Partial<AgentStatus>);
      expect(leadsOf(worker, [narrow, narrowRunner, worker]), String(mode)).toEqual([]);
      expect(chefOf(worker, [narrow, narrowRunner, worker])).toBeUndefined();
    }
    expect(leadsOf(worker, [agent('lead', { role: 'orchestrator', permissionMode: 'auto' }), runner, worker]).map((a) => a.id)).toEqual(['runner']);
  });

  it('9. nobody while the switch is off', () => {
    const worker = agent('w');
    setLeadsAnswerWorkers(false);
    expect(leadsOf(worker, [lead, worker])).toEqual([]);
    expect(mayAnswer('lead', worker, [lead, worker])).toBe(false);
    expect(chefOf(worker, [lead, worker])).toBeUndefined();
  });
});

describe('the register', () => {
  const base = {
    agentId: 'w', agentName: 'W', cli: 'codex', tool: 'codex', subject: 'Would you like to run the following command? rm -rf build',
    fingerprint: 'f'.repeat(64), decision: 'allow' as const, by: { kind: 'chef' as const, id: 'lead', name: 'Lead' }, delivered: 'typed' as const,
  };

  it('10, 11. writes who, what, when and whether it reached the CLI, in ~/.tars-private', () => {
    const entry = recordDecision(base);
    expect(entry.id).toMatch(/^pd-[0-9a-f]{8}$/);
    expect(Date.parse(entry.at)).not.toBeNaN();
    expect(DECISIONS_FILE.startsWith(PRIVATE_DIR + path.sep)).toBe(true);
    expect(DECISIONS_FILE.startsWith(DATA_DIR + path.sep)).toBe(false);
    expect(decisionsOf()).toEqual([entry]);
  });

  it('12. newest first, one agent\'s alone, and as many as asked', () => {
    const a = recordDecision(base);
    const b = recordDecision({ ...base, agentId: 'x', agentName: 'X' });
    const c = recordDecision({ ...base, decision: 'deny', by: { kind: 'delay', minutes: 10 }, delivered: 'not-delivered', deliveredWhy: 'its dialog had gone' });
    expect(decisionsOf().map((e) => e.id)).toEqual([c.id, b.id, a.id]);
    expect(decisionsOf({ agentId: 'w' }).map((e) => e.id)).toEqual([c.id, a.id]);
    expect(decisionsOf({ limit: 1 }).map((e) => e.id)).toEqual([c.id]);
  });

  it('13. a torn line is skipped', () => {
    const a = recordDecision(base);
    fs.appendFileSync(DECISIONS_FILE, '{"id":"pd-1234');
    fs.appendFileSync(DECISIONS_FILE, '\nnot json\n');
    const b = recordDecision(base);
    expect(decisionsOf().map((e) => e.id)).toEqual([b.id, a.id]);
  });

  it('14. the window is told of each new decision', () => {
    const seen: string[] = [];
    const off = onDecision((e) => seen.push(e.id));
    const a = recordDecision(base);
    off();
    recordDecision(base);
    expect(seen).toEqual([a.id]);
  });
});
