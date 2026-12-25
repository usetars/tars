import * as fs from 'fs';
import * as crypto from 'crypto';
import { privatePath } from '../constants';
import { writeSecretFileSync } from '../utils/secret-file';
import { hasOrchestratorPowers } from '../core/agent-role';
import { levelOf } from '../core/permission-ceiling';
import type { AgentStatus } from '../types';

/**
 * A worker's question answered by its lead (BAC-906, line 7 of the 2.1.0 matrix).
 *
 * The owner's decision of 17/12, about 13:00, relayed by HQ (reports/audit-row7-lead-approves.md): a worker's
 * permission question, or its question, goes first to its own lead, who may allow or deny that one question, "tout,
 * quel que soit le cli ou le modèle". His reason: his agents run in bypass, where they do all of it without asking
 * anyone. What stays, without exception:
 * - only the worker's own lead answers, read from the fleet (leadsOf), with its own token, one exact question by its
 *   fingerprint, allow or deny and nothing else (permission-asks.ts leadDecides);
 * - the question reaches the lead as data, the JSON result of a tool it calls (worker_questions), never text typed into
 *   its terminal;
 * - every decision is written to a register the window shows (recordDecision), and the person's answer always wins;
 * - the owner's switch, below, on by default by his decision.
 *
 * The switch lives in ~/.tars-private/owner-switches.json beside chromeActsWithoutAsking, set only by the window's own
 * channel. Read at Tars's start, then held: the window's change takes effect at the next question, and a write of the
 * file by anything else (a bypass agent can reach ~/.tars-private) is taken at the next start only, never at once (the
 * Audit's L3 on #582, which Chrome's switch already follows).
 */

export const LEADS_SWITCH_FILE = privatePath('owner-switches.json');
const KEY = 'leadsAnswerWorkers';

/** The owner's switches file as an object; {} when it is missing or not one. */
function readSwitches(): Record<string, unknown> {
  try {
    const parsed = JSON.parse(fs.readFileSync(LEADS_SWITCH_FILE, 'utf-8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** One owner's switch written, the file's other switches kept: Chrome's and this one share the file. */
export function writeOwnerSwitch(key: string, value: boolean | string[]): void {
  writeSecretFileSync(LEADS_SWITCH_FILE, `${JSON.stringify({ ...readSwitches(), [key]: value }, null, 2)}\n`);
}

/** Off only for `false` itself: the owner's default is on. */
let held = true;

/** Tars's start (main.ts), before any agent is loaded: the one read of the private file in a run. */
export function loadLeadsSwitch(): void {
  held = readSwitches()[KEY] !== false;
  if (!held) console.log('[leads] orchestrators answer their workers\' questions: off, read at the start');
}

export function leadsAnswerWorkers(): boolean {
  return held;
}

/** The window's change: true or false only, written to the private file, then held. */
export function setLeadsAnswerWorkers(value: unknown): { success: true; on: boolean } | { success: false; on: boolean; error: string } {
  if (typeof value !== 'boolean') return { success: false, on: held, error: 'on or off: true or false' };
  try {
    writeOwnerSwitch(KEY, value);
  } catch (err) {
    return { success: false, on: held, error: `${LEADS_SWITCH_FILE} could not be written: ${err instanceof Error ? err.message : String(err)}` };
  }
  held = value;
  console.log(`[leads] orchestrators answer their workers' questions: ${value ? 'on' : 'off'}, set from the window`);
  return { success: true, on: value };
}

/** The window's own channel. No API route reaches it, so no agent does. */
export function registerLeadsSwitchHandlers(ipc: { handle(channel: string, listener: (event: unknown, ...args: unknown[]) => unknown): void }): void {
  ipc.handle('leadsAnswerWorkers:get', () => ({ on: leadsAnswerWorkers() }));
  ipc.handle('leadsAnswerWorkers:set', (_event, value) => setLeadsAnswerWorkers(value));
}

/** Test seam: what a start of Tars does. */
export function resetLeadsSwitch(): void {
  loadLeadsSwitch();
}

type FleetAgent = Pick<AgentStatus, 'id' | 'name' | 'role' | 'projectPath' | 'requestedBy' | 'permissionMode' | 'skipPermissions'> & { kind?: string };

/**
 * Who may answer this worker's questions, read from the fleet (the Audit's condition 2): its project's orchestrator,
 * and the agent that handed it its task when that agent has an orchestrator's powers in the same project. Never
 * another project's agent, never a worker, never the worker itself. Only one in bypass (the Audit's M1 on #926, the
 * orchestrator's decision of 17/12, 13:00): a lead in auto, normal or plan would allow for its workers, one call at a
 * time, what its own mode does not let it do, so its workers' questions go to the person. None while the switch is off.
 */
export function leadsOf<A extends FleetAgent>(worker: FleetAgent, fleet: Iterable<A>): A[] {
  if (!held || !worker.projectPath) return [];
  const all = [...fleet];
  const qualified = (a: A | undefined): a is A => !!a && a.id !== worker.id && hasOrchestratorPowers(a)
    && a.projectPath === worker.projectPath && levelOf(a) === 'bypass';
  const lead = all.find((a) => qualified(a) && a.role === 'orchestrator' && a.kind !== 'chat');
  const asker = worker.requestedBy?.agentId ? all.find((a) => a.id === worker.requestedBy!.agentId) : undefined;
  const leads: A[] = [];
  if (qualified(asker)) leads.push(asker);
  if (lead && lead !== asker) leads.push(lead);
  return leads;
}

/** The lead a question is shown to: whoever handed the task when it may answer, else the project's orchestrator. */
export function chefOf(worker: FleetAgent, fleet: Iterable<FleetAgent>): { id: string; name: string } | undefined {
  const lead = leadsOf(worker, fleet)[0];
  return lead ? { id: lead.id, name: lead.name || lead.id } : undefined;
}

export function mayAnswer(callerId: string, worker: FleetAgent, fleet: Iterable<FleetAgent>): boolean {
  return leadsOf(worker, fleet).some((a) => a.id === callerId);
}

/** One decision on a worker's question (src/types/electron.d.ts PermissionDecisionEntry). */
export interface PermissionDecisionEntry {
  id: string;
  at: string;
  agentId: string;
  agentName: string;
  cli: string;
  tool: string;
  subject: string;
  fingerprint: string;
  decision: 'allow' | 'deny';
  by: { kind: 'chef'; id: string; name: string } | { kind: 'person' } | { kind: 'delay'; minutes: number } | { kind: 'owner-switch'; name: string };
  reason?: string;
  delivered: 'hook' | 'typed' | 'not-delivered';
  deliveredWhy?: string;
}

/** Where the register is kept: out of every agent's folders, so that no worker writes a decision nobody made. */
export const DECISIONS_FILE = privatePath('permission-decisions.jsonl');
/** Past this, the register moves to .1 and starts again. */
const DECISIONS_MAX_BYTES = 2 * 1024 * 1024;

const listeners = new Set<(entry: PermissionDecisionEntry) => void>();

/** Writes one decision and tells the window. Never throws: a decision stands even if the register cannot take it. */
export function recordDecision(decision: Omit<PermissionDecisionEntry, 'id' | 'at'>): PermissionDecisionEntry {
  const entry: PermissionDecisionEntry = { id: `pd-${crypto.randomBytes(4).toString('hex')}`, at: new Date().toISOString(), ...decision };
  try {
    try {
      if (fs.statSync(DECISIONS_FILE).size > DECISIONS_MAX_BYTES) fs.renameSync(DECISIONS_FILE, `${DECISIONS_FILE}.1`);
    } catch { /* no register yet */ }
    if (!fs.existsSync(DECISIONS_FILE)) writeSecretFileSync(DECISIONS_FILE, '');
    fs.appendFileSync(DECISIONS_FILE, `${JSON.stringify(entry)}\n`);
  } catch (err) {
    console.error('[leads] the register could not be written:', err instanceof Error ? err.message : err);
  }
  for (const listener of listeners) {
    try { listener(entry); } catch { /* a listener's failure is its own */ }
  }
  return entry;
}

/** The register, newest first; one agent's when asked; 200 by default. A line that is not a decision is skipped. */
export function decisionsOf(opts: { agentId?: string; limit?: number } = {}): PermissionDecisionEntry[] {
  const limit = Number.isInteger(opts.limit) && opts.limit! > 0 ? Math.min(opts.limit!, 2000) : 200;
  let text = '';
  try { text = fs.readFileSync(DECISIONS_FILE, 'utf-8'); } catch { return []; }
  const out: PermissionDecisionEntry[] = [];
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
    let entry: PermissionDecisionEntry;
    try { entry = JSON.parse(lines[i]); } catch { continue; }
    if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string' || typeof entry.agentId !== 'string') continue;
    if (opts.agentId && entry.agentId !== opts.agentId) continue;
    out.push(entry);
  }
  return out;
}

export function onDecision(listener: (entry: PermissionDecisionEntry) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Test seam: an empty register and no listener. */
export function resetDecisions(): void {
  listeners.clear();
  fs.rmSync(DECISIONS_FILE, { force: true });
  fs.rmSync(`${DECISIONS_FILE}.1`, { force: true });
}
