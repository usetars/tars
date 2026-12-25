import type { AgentStatus, AgentWaitingOn, AppSettings } from '../types';
import { createHash } from 'crypto';
import * as path from 'path';
import { agents } from '../core/agent-manager';
import { DATA_DIR } from '../constants';
import { retentionLog } from './agent-tmp';
import { redactSecrets } from '../utils/redact-secrets';
import { chefOf, leadsAnswerWorkers, mayAnswer, recordDecision, type PermissionDecisionEntry } from './lead-answers';

/**
 * Permissions decided by Tars (mods step 2, ETUDE-MODS-CLAUDE-CODE.md §2).
 *
 * When Claude Code would put a tool call to its permission dialog, the state
 * mod's `classic.PermissionRequest` hook asks Tars instead (POST
 * /api/hooks/permission; until 2.0.7 its `tool.check`, which also caught calls
 * the auto mode classifier was about to allow), and
 * the request is held here until the window answers (agent:answerPermission):
 * allow or deny is then Claude Code's decision, with no dialog and nothing
 * typed into the terminal. A question handed back (`ask`) and one whose
 * session ends go back to the engine, whose own decision then stands: the
 * dialog, as before the mod. One nobody answers within the owner's delay
 * (`permissionAskMinutes`, 10 by default) is refused with a reason the model
 * reads, so the agent takes another way instead of freezing at a dialog all
 * night (2.0.5, fix-permission-dialogs-2810.md; until then it went back to
 * the dialog, and three projects' agents waited there until morning). Tars
 * allows nothing by itself, but for what the owner turned on in the settings
 * (chromeActsWithoutAsking, services/chrome-without-asking.ts). Since 2.0.7 the
 * mod sends every field whole, a file's new content included (approve-everywhere):
 * the window can allow every question but one Tars cannot show whole (a file
 * tool without its content, a field past the 3 MiB a request carries), which is
 * held for an agent in bypass only, and the window may refuse it, never allow
 * it (hooks-routes.ts). Every decision is written to
 * ~/.tars/logs/permissions.log with who or what decided. Measured on 2.1.289:
 * a hook may await Tars past its 10 s budget, since a `$` call in flight is not
 * counted, and the model reads a deny's reason.
 *
 * The window answers, and since 2.1.0 the worker's own lead (BAC-906, the owner's decision of 17/12, "tout, quel que
 * soit le cli ou le modèle"): leadDecides, behind the lead's route (api-routes/lead-routes.ts), checks from the
 * caller's token that it is that worker's lead in the fleet (lead-answers.ts leadsOf), names the exact question by its
 * fingerprint, and allows or denies, nothing else. No other agent answers: one that could would allow its own calls,
 * or a teammate's. Every allow or deny, whoever made it, goes to the register (lead-answers.ts recordDecision).
 *
 * A question's answer goes back by its CLI's hook (the state mod, Qwen Code's PermissionRequest), or, for a CLI whose
 * only question is on its screen (codex, Antigravity, OpenCode), typed at its dialog by `deliver`, which reads the
 * screen again first and types nothing if it changed (`answerVia: 'typed'`).
 */

export type PermissionDecision = 'allow' | 'deny' | 'ask';
export type PermissionAnswer = { decision: PermissionDecision; reason?: string; fingerprint?: string };
/** Not decided yet: the mod asks again for the same call. */
export type PermissionPending = { decision: 'pending' };

/** How long a question is held for the window before Tars refuses it, from its first ask, by default. */
export const PERMISSION_HOLD_MS = 10 * 60_000;
/** The owner's setting's range, in minutes: past 60 the state mod stops asking first (its MAX_ASKS) and the dialog shows. */
const HOLD_MINUTES_MAX = 60;

/** The hold the owner set (`permissionAskMinutes`), or the default when it is not a whole number of minutes in range. */
export function permissionHoldMs(settings: Pick<AppSettings, 'permissionAskMinutes'> | undefined): number {
  const m = settings?.permissionAskMinutes;
  return typeof m === 'number' && Number.isInteger(m) && m >= 1 && m <= HOLD_MINUTES_MAX ? m * 60_000 : PERMISSION_HOLD_MS;
}

/** Where every decision is written, with who or what decided: ~/.tars/logs/permissions.log, moved to .1 past 256 KB. */
export const PERMISSION_LOG = path.join(DATA_DIR, 'logs', 'permissions.log');

/** One line per decision: the agent, the tool, the decision, who decided, and what was asked (masked, one line, cut at 300). */
export function logPermission(agent: { id: string; name?: string } | undefined, agentId: string, tool: string, decision: string, by: string, subject: string): void {
  // Masked: every agent can read the log (the Audit's L3 on #538). A subject can hold a file of 3 MiB since 2.0.7:
  // masked on its first 2,000 characters only, which hold the 300 written and any secret that reaches into them.
  const what = redactSecrets(subject.slice(0, 2000)).replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').slice(0, 300);
  retentionLog(`[permission] ${agent?.name || agentId} (${agentId}) ${tool} ${decision} by ${by}: ${what}`, PERMISSION_LOG);
}
/**
 * How long one ask is held before Tars answers `pending`. Measured on 2.1.289
 * (e2e/mod-permissions.live.spec.ts): a request held about 30 s ended under
 * the mod, and Claude Code showed its dialog while Tars still held the
 * question. Well under that, the mod asks again for the same call.
 */
export const PERMISSION_POLL_MS = 20_000;
/** How long a CLI that says what became of an answer (HoldOptions.confirms) has to say it, before it reads as not delivered. */
export const CONFIRM_MS = 10_000;
/** How long a decision made between two asks waits for the next one. */
const ANSWER_KEPT_MS = 60_000;

/** What the call is asked about: its tool and the fields a person decides on, whole. */
export type PermissionQuestion = {
  tool: string;
  toolUseId: string;
  fields: Record<string, string>;
  waitingOn: AgentWaitingOn | undefined;
  reason?: string;
  rule?: string;
  /**
   * A question Tars cannot show whole (the state mod): a file tool asked without its content, or a call with a field
   * the mod could not send (one with no JSON, or past what a request to Tars carries, 3 MiB). The window may refuse
   * it, never allow it, since it would approve what it never showed.
   */
  withheld?: boolean;
  /** What was withheld and why, as the mod says it: `<field>: <why>`, joined by `; `. */
  withheldWhy?: string;
  /** Why Tars could not allow it itself: said with the refusal at the delay. */
  notAllowedBecause?: string;
  /** The fields the mod sent as their JSON (a number, a boolean, null, an array, an object), not as text (2.0.7). */
  jsonFields?: string[];
};

/**
 * What a question is about, as the mod computes it for the call it holds:
 * sha256 of the tool and the asked fields, sorted by name, and of the fields
 * sent as JSON when there are any (2.0.7: an answer about `"true"` never allows
 * `true`; a question with none binds as 2.0.6's did). A question and any
 * answer kept for it are bound to it, not to the call's id alone, and every
 * decision names it: the agent's own shell holds the hook token and can read
 * its next call's id from its transcript, so a post for that id with `ls`
 * made JeanBrasse allow a `curl ... | sh` (the gate of #318, Medium 1).
 */
export function questionFingerprint(tool: string, fields: Record<string, string>, jsonFields: string[] = []): string {
  const entries = Object.keys(fields).sort().map(k => [k, fields[k]]);
  const canonical = jsonFields.length ? [tool, entries, [...jsonFields].sort()] : [tool, entries];
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/** The field the window's line opens on, in this order: what runs, the file, the address, the search, the folder. */
const MAIN_FIELDS = ['command', 'file_path', 'notebook_path', 'url', 'query', 'pattern', 'path'];
/** Bash's fields the mod shows as words (the Audit's M1 on #538), said after the command when not their default. */
const BASH_WORDS = ['timeout', 'run_in_background', 'dangerouslyDisableSandbox'];

/**
 * What the window names as asked: every field an allow covers, whole (the Audit's fifth gate of #538, M1: a Grep of
 * `~/.ssh` read as a search for a string). The main field first (the tool's name when there is none, a file as
 * `<tool> <path>`), a search's folder as `in <path>`, then each other field as `<field> <value>`, by name. A Bash's
 * `description` is the model's own words, not what runs, and is left out.
 */
export function subjectOf(tool: string, fields: Record<string, string>): string {
  const main = MAIN_FIELDS.find(k => fields[k]);
  const head = !main ? tool : main === 'file_path' || main === 'notebook_path' ? `${tool} ${fields[main]}` : fields[main];
  const searchIn = (main === 'pattern' || main === 'query') && fields.path ? ` in ${fields.path}` : '';
  const words = Object.keys(fields).sort()
    .filter(k => k !== main && fields[k] && !(searchIn && k === 'path') && !(tool === 'Bash' && (k === 'description' || BASH_WORDS.includes(k))))
    .map(k => `${k} ${fields[k]}`);
  if (tool === 'Bash') {
    if (fields.timeout) words.push(`timeout ${fields.timeout} ms`);
    if (fields.run_in_background === 'true') words.push('in the background');
    if (fields.dangerouslyDisableSandbox === 'true') words.push('outside the sandbox');
  }
  return `${head}${searchIn}${words.length ? ` (${words.join(', ')})` : ''}`;
}

/**
 * What Tars publishes of a question (approve-everywhere, 2.0.7): the window's line, every agents:tick and status
 * event, list_agents and get_agent. Since the mod sends every field whole, a file's content and a field of 3 MiB
 * included, a question rode whole on each tick, twice (its fields and its line). The view holds each field's first
 * 2,000 characters and the first 32 fields, `cut` naming every field it does not hold whole with its length; the
 * window asks for the question whole (permissionQuestionOf, agent:permissionQuestion) to show it before an allow.
 */
export const VIEW_FIELD_CAP = 2000;
export const VIEW_FIELDS_CAP = 32;

/** The question whole, as the window shows it before an allow: every field, its line, and the fingerprint an allow names. */
export type PermissionQuestionWhole = {
  tool: string;
  askedAt: string;
  until: string;
  subject: string;
  fields: Record<string, string>;
  /** The fields sent as their JSON (a number, a boolean, null, an array, an object); [] when none. */
  jsonFields: string[];
  fingerprint: string;
  reason?: string;
  rule?: string;
  withheld?: true;
  withheldWhy?: string;
  /** For a CLI whose question is on its screen: the dialog whole, which is the question decided. */
  screen?: string;
};

/** The view of a question's fields: each at most VIEW_FIELD_CAP, VIEW_FIELDS_CAP of them, and what it cut. */
function viewOf(fields: Record<string, string>): { fields: Record<string, string>; cut: Array<{ field: string; length: number }> } {
  const shown: Record<string, string> = {};
  const cut: Array<{ field: string; length: number }> = [];
  for (const [field, text] of Object.entries(fields)) {
    if (Object.keys(shown).length >= VIEW_FIELDS_CAP) { cut.push({ field, length: text.length }); continue; }
    shown[field] = text.length > VIEW_FIELD_CAP ? text.slice(0, VIEW_FIELD_CAP) : text;
    if (text.length > VIEW_FIELD_CAP) cut.push({ field, length: text.length });
  }
  return { fields: shown, cut };
}

/** How an answer typed at a CLI's dialog went: typed, or not, and why (the screen changed, the dialog had gone). */
export type TypedDelivery = { delivered: 'hook' | 'typed' | 'not-delivered'; why?: string; /** Its key was typed, and nothing said in time what the CLI did with it. */ unconfirmed?: true; /** The person's keys dropped meanwhile (N1). */ dropped?: number };

/** Where a question came from and how its answer goes back: the CLI's hook (the default), or typed at its dialog. */
export type HoldOptions = {
  /** The worker's provider id, for the register: claude by default. */
  cli?: string;
  answerVia?: 'hook' | 'typed';
  /** For a typed answer: the dialog whole, as the screen shows it. */
  screen?: string;
  /** For a typed answer: types the CLI's own choice for this decision, the screen read again first, unless `stopped` says why not. */
  deliver?: (decision: 'allow' | 'deny', stopped?: () => string | undefined) => TypedDelivery | Promise<TypedDelivery>;
  /** For a typed answer: whether the dialog shows a choice for this decision. One it does not show is never taken. */
  offers?: (decision: 'allow' | 'deny') => boolean;
  /**
   * The CLI says itself what became of an answer (kilo's plugin, permissionTaken and permissionNotTaken): the question
   * closes on that word, never on Tars's answer. Until then it stays held and the agent waiting, so nothing is typed.
   */
  confirms?: boolean;
};

/** What Tars tells besides the window: the lead, of a question now its to answer, and lead and person at the delay. */
export type PermissionNotices = {
  askedLead?: (worker: AgentStatus, lead: { id: string; name: string }) => void;
  /** `atTerminal`: a question answered by a key, which the delay leaves at the worker's terminal for the person. */
  expired?: (worker: AgentStatus, lead: { id: string; name: string } | undefined, subject: string, atTerminal: boolean) => void;
};
let notices: PermissionNotices = {};
export function setPermissionNotices(next: PermissionNotices): void {
  notices = next;
}

type Held = {
  agentId: string;
  toolUseId: string;
  fingerprint: string;
  /** For the log: the tool and what it asked, as the view says it. */
  tool: string;
  subject: string;
  /** The question whole, for the window (permissionQuestionOf). */
  whole: PermissionQuestionWhole;
  /** The asks waiting on it now: one, or none between two asks. */
  waiters: Set<(answer: PermissionAnswer) => void>;
  timer: ReturnType<typeof setTimeout>;
  /** Tells the window and the watchers, at the question and at its end. */
  changed: (agent: AgentStatus) => void;
  /** Its content withheld: the window cannot allow it. */
  withheld: boolean;
  cli: string;
  answerVia: 'hook' | 'typed';
  deliver?: HoldOptions['deliver'];
  offers?: (decision: 'allow' | 'deny') => boolean;
  /** The person's (isPersons): no lead answers it. */
  keptByPerson: boolean;
  confirms: boolean;
  /** An answer given to a CLI that confirms, until it says it took it (`handed`: one of its asks got it). */
  onItsWay?: { answer: PermissionAnswer; by: string; who: PermissionDecisionEntry['by']; handed: boolean; settle: (went: TypedDelivery) => void };
};

/**
 * The question as another agent reads it (list_agents, get_agent): a token or a URL's password in the command masked
 * (the Audit's L3 on #538). The window, where the owner decides, keeps it whole.
 */
export function maskedAsk(ask: NonNullable<AgentStatus['permissionAsk']>): NonNullable<AgentStatus['permissionAsk']> {
  return {
    ...ask,
    subject: redactSecrets(ask.subject),
    fields: Object.fromEntries(Object.entries(ask.fields).map(([k, v]) => [k, redactSecrets(v)])),
  };
}

/** One question per agent: a turn makes one tool call at a time ask. */
const held = new Map<string, Held>();
/**
 * What is the person's in this turn, per agent, until it ends. `says`: the questions they took back or answered, which
 * their program may ask again (its screen drawn again, its answer lost). `open`: one they took back or refused, or
 * whose yes is not known to have arrived: every question of the agent is theirs until a yes of theirs arrives. After a
 * no, the model often asks for the same thing otherwise.
 */
type Persons = { says: Set<string>; open?: object };
const persons = new Map<string, Persons>();
function personsOf(agentId: string): Persons {
  const theirs = persons.get(agentId) ?? { says: new Set<string>() };
  persons.set(agentId, theirs);
  return theirs;
}
/** What a question asks: its command when it has one, never the model's words on it nor the rest of the screen. */
function saysOf(tool: string, fields: Record<string, string>): string {
  const command = fields.command || /^ *\$ [\s\S]*(?=\n *[›>]? *1\. )/m.exec(fields.dialog ?? '')?.[0];
  const asked: Record<string, string> = command ? { command } : fields;
  return JSON.stringify([tool, ...Object.keys(asked).sort().map((k) => [k, asked[k].replace(/[\s›>]+/g, '')])]);
}
/** Whether a question is the person's: a screen that does not prove what it asks is, once they answered in this turn. */
function isPersons(agentId: string, tool: string, fields: Record<string, string>, unproven: boolean): boolean {
  const theirs = persons.get(agentId);
  return !!theirs && (!!theirs.open || unproven || theirs.says.has(saysOf(tool, fields)));
}
function toPerson(entry: Held): void {
  // The lead's answer that its program did not get yet stops there.
  if (entry.onItsWay?.who.kind === 'chef' && !entry.onItsWay.handed) notTaken(entry, KEPT);
  const theirs = personsOf(entry.agentId);
  theirs.says.add(saysOf(entry.tool, entry.whole.fields));
  // Their word while an answer of theirs is on its way is a later one: that answer arriving does not settle it.
  theirs.open = entry.onItsWay?.who.kind === 'person' ? {} : entry;
  entry.keptByPerson = true;
  const ask = agents.get(entry.agentId)?.permissionAsk;
  if (ask) ask.keptByPerson = true;
}
/**
 * Their word while Tars holds none, an answer on its way to a key perhaps: theirs, unless the agent is at rest. One
 * that still waits for its program to ask again, a lead's or a yes of theirs, goes nowhere: it is asked again.
 */
function toPersonUnheld(agentId: string): void {
  const given = kept.get(agentId);
  if (given && (given.who?.kind === 'chef' || given.answer.decision === 'allow')) {
    clearTimeout(given.timer);
    kept.delete(agentId);
    if (given.who) writeNotDelivered(given.entry, given.answer, given.by, given.who, KEPT);
  }
  const at = agents.get(agentId);
  if (at?.status === 'running' || (at?.status === 'waiting' && at.waitingReason !== 'idle')) personsOf(agentId).open = {};
}
/** Why a lead's answer on its way stops there. */
const KEPT = 'the person took this question back';
/** The person's yes to `answered` arrived: another question is the lead's again, one held meanwhile too. */
function personAnswered(answered: Held): void {
  const theirs = persons.get(answered.agentId);
  if (theirs?.open !== answered) return;
  theirs.open = undefined;
  const entry = held.get(answered.agentId);
  const agent = agents.get(answered.agentId);
  if (!entry || !agent?.permissionAsk || isPersons(agent.id, entry.tool, entry.whole.fields, entry.answerVia === 'typed' && entry.withheld)) return;
  entry.keptByPerson = false;
  delete agent.permissionAsk.keptByPerson;
  entry.changed(agent);
  tellLead(agent);
}
/** The lead told of a question that is its to answer. */
function tellLead(agent: AgentStatus): void {
  const lead = chefOf(agent, agents.values());
  if (!lead) return;
  try { notices.askedLead?.(agent, lead); } catch (err) { console.warn('[permission] the notice to the orchestrator failed:', err); }
}
/** A decision no ask was waiting for, kept for the next ask of that very call. */
const kept = new Map<string, { entry: Held; toolUseId: string; fingerprint: string; answer: PermissionAnswer; by: string; who?: PermissionDecisionEntry['by']; timer: ReturnType<typeof setTimeout> }>();

/** Ends a question. For an answer typed at a dialog: how that went, once it is known, and only then written. */
function close(agent: AgentStatus | undefined, entry: Held, answer: PermissionAnswer, by: string, who?: PermissionDecisionEntry['by'], back = 'back to its dialog'): Promise<TypedDelivery> | undefined {
  let arrived: Promise<TypedDelivery> | undefined;
  const log = (what: string) => logPermission(agent, entry.agentId, entry.tool, what, by, entry.subject);
  entry.onItsWay?.settle({ delivered: 'not-delivered', why: 'the question ended before its program said that it took the answer' });
  clearTimeout(entry.timer);
  if (answer.decision === 'ask') log(back);
  else if (entry.answerVia !== 'typed') log(answer.decision);
  else if (who?.kind === 'delay') log('left at its dialog');
  if (held.get(entry.agentId) === entry) held.delete(entry.agentId);
  // A decision, whoever made it, goes to the register; a typed one is typed first, the screen read again.
  if (who && answer.decision !== 'ask') {
    const decision = answer.decision;
    const write = (typed?: TypedDelivery) => recordDecision({
      // Masked, as permissions.log is (the Audit's L2 on #926): the window shows it, and the lead's question tool has it whole.
      agentId: entry.agentId, agentName: agent?.name || entry.agentId, cli: entry.cli, tool: entry.tool, subject: redactSecrets(entry.subject),
      fingerprint: entry.fingerprint, decision, by: who,
      ...(answer.reason ? { reason: answer.reason } : {}),
      delivered: typed ? typed.delivered : 'hook',
      ...(typed?.why ? { deliveredWhy: typed.why } : {}),
    });
    if (entry.answerVia !== 'typed') write();
    else if (!entry.deliver) write({ delivered: 'not-delivered', why: 'nothing could type it' });
    // The delay types nothing into a CLI's dialog (the owner's order of 17/12 evening): the question stays at the
    // terminal, the person's, and nothing was decided, so nothing is written as decided (the Audit's L8 on #926).
    else if (who.kind === 'delay') { /* nothing decided */ }
    // Written once the keys are typed, or once Tars knows it typed nothing.
    else {
      // The person's word comes before the lead's, up to the key.
      const stopped = () => (who.kind === 'chef' && persons.get(entry.agentId)?.open ? KEPT : undefined);
      arrived = Promise.resolve().then(() => entry.deliver!(decision, stopped))
        .catch((err): TypedDelivery => ({ delivered: 'not-delivered', why: String(err) }))
        .then((typed) => { log(typed.why ? `${decision} (${typed.why})` : decision); write(typed); return typed; });
    }
  }
  const decided: PermissionAnswer = answer.decision === 'ask' ? answer : { ...answer, fingerprint: entry.fingerprint };
  // Kept for the hook that asks again. A dialog asks nothing again: held once more, it is a question to answer.
  if (entry.waiters.size === 0 && entry.answerVia !== 'typed' && !entry.confirms) {
    const timer = setTimeout(() => kept.delete(entry.agentId), ANSWER_KEPT_MS);
    kept.set(entry.agentId, { entry, toolUseId: entry.toolUseId, fingerprint: entry.fingerprint, answer: decided, by, who, timer });
  }
  for (const waiter of entry.waiters) waiter(decided);
  entry.waiters.clear();
  // Every end is the window's news, the ones that come by themselves too:
  // the bound, a new session, the turn's end, a dialog shown anyway, the quit.
  if (agent) {
    agent.permissionAsk = undefined;
    entry.changed(agent);
  }
  return arrived;
}

/** Gives an answer to a CLI that confirms: its ask gets it, and the question closes only when the CLI says it took it. */
function sendToConfirm(entry: Held, answer: PermissionAnswer, by: string, who: PermissionDecisionEntry['by']): Promise<TypedDelivery> {
  return new Promise(resolve => {
    const decided: PermissionAnswer = { ...answer, fingerprint: entry.fingerprint };
    const late = setTimeout(() => notTaken(entry, 'its program did not say in 10 seconds that it took the answer'), CONFIRM_MS);
    const settle = (went: TypedDelivery) => { clearTimeout(late); entry.onItsWay = undefined; resolve(went); };
    entry.onItsWay = { answer: decided, by, who, handed: entry.waiters.size > 0, settle };
    for (const waiter of entry.waiters) waiter(decided);
    entry.waiters.clear();
  });
}

/** An answer that did not reach its CLI, in the log and the register. */
function writeNotDelivered(entry: Held, answer: PermissionAnswer, by: string, who: PermissionDecisionEntry['by'], why: string): void {
  if (answer.decision === 'ask') return;
  const agent = agents.get(entry.agentId);
  logPermission(agent, entry.agentId, entry.tool, `${answer.decision} (not delivered: ${why})`, by, entry.subject);
  recordDecision({
    agentId: entry.agentId, agentName: agent?.name || entry.agentId, cli: entry.cli, tool: entry.tool, subject: redactSecrets(entry.subject),
    fingerprint: entry.fingerprint, decision: answer.decision, by: who, ...(answer.reason ? { reason: answer.reason } : {}),
    delivered: 'not-delivered', deliveredWhy: why,
  });
}

/** An answer its CLI did not take: written as such, its question still held and its agent still waiting. */
function notTaken(entry: Held, why: string): void {
  const sent = entry.onItsWay;
  if (!sent || sent.answer.decision === 'ask') return;
  writeNotDelivered(entry, sent.answer, sent.by, sent.who, why);
  sent.settle({ delivered: 'not-delivered', why });
}

/** The question a CLI that confirms speaks of, when it is the one held. */
function confirmedBy(agentId: string, toolUseId: string): Held | undefined {
  const entry = held.get(agentId);
  return entry?.confirms && entry.toolUseId === toolUseId ? entry : undefined;
}

/**
 * The CLI says its question closed, and how: by Tars's answer, or by one given in its own terminal. Any program with the
 * agent's token can say it, so it is never a yes: not for an ask still waiting, nor in the register or the log.
 */
export function permissionTaken(agentId: string, toolUseId: string, decision: 'allow' | 'deny'): void {
  const entry = confirmedBy(agentId, toolUseId);
  if (!entry) return;
  const agent = agents.get(agentId);
  if (agent) running(agent);
  const sent = entry.onItsWay;
  if (sent?.answer.decision === decision) {
    sent.settle({ delivered: 'hook' });
    close(agent, entry, sent.answer, sent.by, sent.who);
    return;
  }
  sent?.settle({ delivered: 'not-delivered', why: 'the question was answered in its terminal first' });
  // A no that is not Tars's answer was given in its terminal: the person's, as one from the window.
  if (decision === 'deny') toPerson(entry);
  close(agent, entry, { decision: 'ask' }, 'the word of its program', undefined, 'answered in its terminal');
}

/** The CLI says it did not take Tars's answer: its question is still open. */
export function permissionNotTaken(agentId: string, toolUseId: string, why: string): void {
  const entry = confirmedBy(agentId, toolUseId);
  if (entry) notTaken(entry, why);
}

/** One ask's wait: the decision, or `pending` after the poll. */
function waitOn(entry: Held, pollMs: number): Promise<PermissionAnswer | PermissionPending> {
  return new Promise(resolve => {
    const waiter = (answer: PermissionAnswer) => { clearTimeout(poll); resolve(answer); };
    const poll = setTimeout(() => { entry.waiters.delete(waiter); resolve({ decision: 'pending' }); }, pollMs);
    entry.waiters.add(waiter);
  });
}

/**
 * The mod's question about one call. The first ask holds the agent `waiting`
 * on that permission and tells the window (`changed`, as a hook's status post
 * does); an ask again for the same call, the same id and the same fields,
 * joins it. Each ask gets the decision, or `pending` after `pollMs`, and the
 * question goes back to the dialog (`ask`) once `holdMs` has passed since its
 * first ask.
 */
export function holdPermissionAsk(
  agent: AgentStatus,
  question: PermissionQuestion,
  changed: (agent: AgentStatus) => void,
  holdMs: number = PERMISSION_HOLD_MS,
  pollMs: number = PERMISSION_POLL_MS,
  opts: HoldOptions = {},
): Promise<PermissionAnswer | PermissionPending> {
  const fingerprint = questionFingerprint(question.tool, question.fields, question.jsonFields);
  const decided = kept.get(agent.id);
  if (decided) {
    kept.delete(agent.id);
    clearTimeout(decided.timer);
    if (decided.toolUseId === question.toolUseId && decided.fingerprint === fingerprint) {
      if (decided.answer.decision === 'allow') personAnswered(decided.entry);
      return Promise.resolve(decided.answer);
    }
  }
  const current = held.get(agent.id);
  if (current && current.toolUseId === question.toolUseId && current.fingerprint === fingerprint) {
    if (!current.onItsWay || current.onItsWay.handed) return waitOn(current, pollMs);
    current.onItsWay.handed = true;
    return Promise.resolve(current.onItsWay.answer);
  }
  // A question still held is about another call, or about this call's id
  // with other fields: one its engine gave up on, or a post that was not the
  // mod's. It goes back to its dialog, and this one is shown afresh.
  if (current) close(agent, current, { decision: 'ask' }, 'its engine, which asked about another call');

  const keptByPerson = isPersons(agent.id, question.tool, question.fields, opts.answerVia === 'typed' && question.withheld === true);
  const minutes = Math.round(holdMs / 60_000);
  const askedAt = new Date();
  const until = new Date(askedAt.getTime() + holdMs).toISOString();
  const view = viewOf(question.fields);
  const viewSubject = subjectOf(question.tool, view.fields);
  const jsonFields = [...(question.jsonFields ?? [])].sort();
  const entry: Held = {
    agentId: agent.id,
    toolUseId: question.toolUseId,
    fingerprint,
    tool: question.tool,
    subject: viewSubject,
    whole: {
      tool: question.tool, askedAt: askedAt.toISOString(), until,
      subject: subjectOf(question.tool, question.fields), fields: { ...question.fields }, jsonFields, fingerprint,
      ...(question.reason ? { reason: question.reason } : {}),
      ...(question.rule ? { rule: question.rule } : {}),
      ...(question.withheld ? { withheld: true as const } : {}),
      ...(question.withheld && question.withheldWhy ? { withheldWhy: question.withheldWhy } : {}),
      ...(opts.screen ? { screen: opts.screen } : {}),
    },
    waiters: new Set(),
    // Unanswered: refused, with what the agent can do instead, and it runs on.
    // Never back to the dialog, where nobody may answer until morning.
    timer: setTimeout(() => {
      const why = question.notAllowedBecause ? ` Tars could not allow it itself: ${question.notAllowedBecause}.` : '';
      const lead = entry.keptByPerson ? undefined : chefOf(agent, agents.values());
      const refusal: PermissionAnswer = { decision: 'deny', reason: expiredReason(minutes) + why };
      const by = `the delay (${minutes} minute${minutes === 1 ? '' : 's'})`;
      const tell = (atTerminal: boolean) => {
        try { notices.expired?.(agent, lead, entry.subject, atTerminal); } catch (err) { console.warn('[permission] the notice of a refusal at the delay failed:', err); }
      };
      if (entry.confirms) {
        // An answer already on its way is the one that counts; a refusal not taken leaves the question at its terminal.
        if (!entry.onItsWay) void sendToConfirm(entry, refusal, by, { kind: 'delay', minutes }).then((went) => tell(went.delivered === 'not-delivered'));
        return;
      }
      // A question answered by a key stays at its terminal: the worker still waits there for the person.
      if (entry.answerVia !== 'typed') running(agent);
      close(agent, entry, refusal, by, { kind: 'delay', minutes });
      tell(entry.answerVia === 'typed');
    }, holdMs),
    changed,
    withheld: question.withheld === true,
    cli: opts.cli ?? agent.provider ?? 'claude',
    answerVia: opts.answerVia ?? 'hook',
    ...(opts.deliver ? { deliver: opts.deliver } : {}),
    ...(opts.offers ? { offers: opts.offers } : {}),
    keptByPerson,
    confirms: opts.confirms === true,
  };
  held.set(agent.id, entry);
  agent.status = 'waiting';
  agent.waitingReason = 'permission';
  agent.dialogSince = askedAt.toISOString();
  agent.waitingOn = question.waitingOn;
  const viewJson = jsonFields.filter(k => Object.hasOwn(view.fields, k));
  agent.permissionAsk = {
    tool: question.tool,
    askedAt: askedAt.toISOString(),
    until,
    subject: viewSubject,
    fields: view.fields,
    ...(viewJson.length ? { jsonFields: viewJson } : {}),
    // Shown whole, its fingerprint is the window's to name; cut, only the whole question gives it.
    ...(view.cut.length ? { cut: view.cut } : { fingerprint }),
    ...(question.reason ? { reason: question.reason } : {}),
    ...(question.rule ? { rule: question.rule } : {}),
    ...(question.withheld ? { withheld: true as const } : {}),
    ...(question.withheld && question.withheldWhy ? { withheldWhy: question.withheldWhy } : {}),
    answerVia: entry.answerVia,
    ...(opts.screen ? { screen: opts.screen } : {}),
    ...(keptByPerson ? { keptByPerson: true as const } : {}),
  };
  // The lead it is shown to, while the owner's switch is on (lead-answers.ts).
  const lead = chefOf(agent, agents.values());
  if (lead) agent.permissionAsk.chef = lead;
  agent.lastActivity = askedAt.toISOString();
  console.log(`[permission] ${agent.name || agent.id} asks Tars: ${question.tool}${question.waitingOn ? ` ${question.waitingOn.text}` : ''}`);
  const wait = waitOn(entry, pollMs);
  changed(agent);
  if (!keptByPerson) tellLead(agent);
  return wait;
}

/** What the model reads when nobody answered in time: why, and what to do instead of waiting. */
function expiredReason(minutes: number): string {
  return `Nobody answered this permission question in Tars within ${minutes} minute${minutes === 1 ? '' : 's'}, so Tars refused it. Do not wait `
    + 'for it and do not ask again for the same call: take another way. Write a file with the Write tool, not a '
    + 'heredoc or a redirection in a shell command; split a compound command into simple ones; work inside your own '
    + 'worktree or temporary folders. Or go on with the rest and say in your report what you needed and why.';
}

/** The agent runs again: its question was decided. */
function running(agent: AgentStatus): void {
  agent.status = 'running';
  agent.waitingReason = undefined;
  agent.waitingOn = undefined;
  agent.dialogSince = undefined;
  agent.lastActivity = new Date().toISOString();
}

function reasonFor(decision: PermissionDecision, by: string, reason?: string): string | undefined {
  const why = typeof reason === 'string' ? reason.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim().slice(0, 200) : '';
  if (decision === 'allow') return `${by} allowed it in Tars`;
  if (decision === 'deny') return `${by} refused it in Tars${why ? `: ${why}` : ''}`;
  return undefined;
}

/** The question held for this agent, whole, for the window to show before an allow; undefined when none is held. */
export function permissionQuestionOf(agentId: string): PermissionQuestionWhole | undefined {
  const whole = held.get(agentId)?.whole;
  return whole ? { ...whole, fields: { ...whole.fields }, jsonFields: [...whole.jsonFields] } : undefined;
}

/** Why the window's answer changed nothing (the Audit's L2 on #588): the window says what really happened. */
export type PermissionRefusal = 'no-question' | 'another-question' | 'read-first' | 'withheld' | 'not-a-decision';

const REFUSALS: Record<PermissionRefusal, string> = {
  'no-question': 'Tars no longer holds this question: if its terminal asks, answer there',
  'another-question': 'The agent asked about another call meanwhile: read the new question before you answer it',
  'read-first': 'An allow names the question it was given for: open the question whole, then allow it',
  'withheld': 'Tars could not receive this question whole, so it cannot be allowed here: refuse it, or answer it in the terminal',
  'not-a-decision': 'An answer is allow, deny or ask',
};
/** An answer the dialog on the CLI's screen shows no choice for: Tars would type nothing, so the question stays. */
const NO_CHOICE = 'The dialog on its screen shows no choice for this answer, so Tars would type nothing: give another, or answer it in the terminal';
/** An answer while another is on its way to a CLI that confirms: one at a time. */
const ON_ITS_WAY = 'An answer to this question is on its way: Tars waits for its program to say that it took it';

/**
 * The window's answer to the agent's held question: allow or deny decide the
 * call and the agent runs on; ask hands it back to the terminal's dialog. The
 * window is told through the question's own `changed`. `fingerprint`, the one
 * the window read (approve-everywhere): an answer naming another question's
 * changes nothing, and every allow names it (the Audit's M1 on #588: an allow
 * with none landed on a question asked between the read and the click). A deny
 * or an ask may come without one. Refused, nothing changed, with why. `arrived`, for a CLI that confirms: how it went.
 */
export function decidePermission(
  agentId: string, decision: PermissionDecision, by: string, reason?: string, fingerprint?: string,
): { ok: true; arrived?: Promise<TypedDelivery> } | { ok: false; code: PermissionRefusal; error: string } {
  const refuse = (code: PermissionRefusal) => ({ ok: false as const, code, error: REFUSALS[code] });
  if (decision !== 'allow' && decision !== 'deny' && decision !== 'ask') return refuse('not-a-decision');
  const entry = held.get(agentId);
  if (!entry) {
    toPersonUnheld(agentId);
    return refuse('no-question');
  }
  // The person's from here on, whatever becomes of this answer.
  toPerson(entry);
  const named = typeof fingerprint === 'string' ? fingerprint : undefined;
  if (named !== undefined && named !== entry.fingerprint) return refuse('another-question');
  // Content the window never showed is never allowed from it: refused, or handed back to the dialog.
  if (decision === 'allow' && entry.withheld) return refuse('withheld');
  if (decision === 'allow' && named === undefined) return refuse('read-first');
  if (decision !== 'ask' && entry.offers?.(decision) === false) return { ok: false, code: 'not-a-decision', error: NO_CHOICE };
  if (entry.onItsWay) return { ok: false, code: 'not-a-decision', error: ON_ITS_WAY };
  const agent = agents.get(agentId);
  const text = reasonFor(decision, by, reason);
  if (entry.confirms && decision !== 'ask') {
    const sent = sendToConfirm(entry, text ? { decision, reason: text } : { decision }, by, { kind: 'person' });
    void sent.then((went) => { if (decision === 'allow' && went.delivered === 'hook') personAnswered(entry); });
    return { ok: true, arrived: sent };
  }
  if (agent && decision !== 'ask') running(agent);
  // By a hook, an ask that waits has it now; between two asks, the next one of that call (`kept`).
  const taken = decision === 'allow' && entry.answerVia !== 'typed' && entry.waiters.size > 0;
  const typed = close(agent, entry, text ? { decision, reason: text } : { decision }, by, { kind: 'person' });
  void typed?.then((went) => { if (decision === 'allow' && went.delivered === 'typed') personAnswered(entry); });
  if (taken) personAnswered(entry);
  return { ok: true };
}

/** Why a lead's answer changed nothing (api-routes/lead-routes.ts), each with the status the route answers. */
export type LeadRefusal = 'switch-off' | 'not-your-worker' | 'no-question' | 'another-question' | 'kept-by-person' | 'withheld' | 'no-choice' | 'not-a-decision';
const LEAD_REFUSALS: Record<LeadRefusal, { status: number; error: string }> = {
  'switch-off': { status: 403, error: "The owner turned off orchestrators answering their workers' questions: only the person answers, in Tars's window" },
  'not-your-worker': { status: 403, error: "Only this worker's orchestrator answers its questions: its project's orchestrator, or the agent with an orchestrator's powers in that project that handed it its task" },
  'no-question': { status: 409, error: 'Tars holds no question for this worker now: it was answered, it ended, or it was refused at the delay' },
  'another-question': { status: 409, error: 'This fingerprint is not the question held for this worker: read it again with worker_questions, and answer the one it shows' },
  'kept-by-person': { status: 409, error: 'The person took this question back, or answered in the window: it is theirs to answer, and your answer changed nothing' },
  'withheld': { status: 409, error: 'Tars could not receive this question whole, so nobody can allow it from Tars: deny it, or leave it to the person at the terminal' },
  'no-choice': { status: 409, error: 'The dialog on its screen shows no choice for this answer, so Tars would type nothing: the question still stands. Answer it otherwise, or leave it to the person at the terminal' },
  'not-a-decision': { status: 400, error: 'An answer is allow or deny, for one question named by its fingerprint, and nothing else: no "always", no changed input' },
};

/**
 * A lead's answer to its worker's question (BAC-906): the caller is the agent its token names, never a header; it has
 * to be this worker's lead in the fleet now, the owner's switch on, the question the one held now (its fingerprint,
 * required), not taken back by the person, and the decision allow or deny. A withheld question may be denied, never
 * allowed: the lead never saw it whole either. `arrived`, for an answer typed at the CLI's dialog: how that went, once
 * Tars knows it, 10 s at most, and the lead is answered only then (leadToldOf).
 */
export function leadDecides(
  callerId: string | undefined, workerId: string, decision: unknown, fingerprint: unknown, reason?: unknown,
): { ok: true; note?: string; arrived?: Promise<TypedDelivery> } | { ok: false; code: LeadRefusal; status: number; error: string } {
  const refuse = (code: LeadRefusal) => ({ ok: false as const, code, ...LEAD_REFUSALS[code] });
  const said: 'allow' | 'deny' | undefined = decision === 'allow' ? 'allow' : decision === 'deny' ? 'deny' : undefined;
  if (!said) return refuse('not-a-decision');
  if (!leadsAnswerWorkers()) return refuse('switch-off');
  const worker = agents.get(workerId);
  const lead = callerId ? agents.get(callerId) : undefined;
  if (!worker || !lead || !mayAnswer(lead.id, worker, agents.values())) return refuse('not-your-worker');
  const entry = held.get(workerId);
  // Said before its fingerprint is compared: the lead may name the one it read before its screen was drawn again.
  if (entry ? entry.keptByPerson : persons.get(workerId)?.open) return refuse('kept-by-person');
  if (!entry) return refuse('no-question');
  if (typeof fingerprint !== 'string' || fingerprint !== entry.fingerprint) return refuse('another-question');
  if (said === 'allow' && entry.withheld) return refuse('withheld');
  if (entry.offers?.(said) === false) return refuse('no-choice');
  if (entry.onItsWay) return { ok: false, code: 'no-question', status: 409, error: ON_ITS_WAY };
  const name = lead.name || lead.id;
  const text = reasonFor(said, `Your orchestrator "${name}"`, typeof reason === 'string' ? reason : undefined);
  if (entry.confirms) {
    const sent = sendToConfirm(entry, text ? { decision: said, reason: text } : { decision: said }, `the orchestrator ${name} (${lead.id})`, { kind: 'chef', id: lead.id, name });
    return { ok: true, arrived: sent };
  }
  running(worker);
  // A no typed at codex's dialog is "No, and tell Codex what to do differently": the turn ends there, and the lead's
  // reason never reaches the worker. The lead is told, and what to do (the Audit's M4 on #926).
  const typedNo = said === 'deny' && entry.answerVia === 'typed';
  const arrived = close(worker, entry, text ? { decision: said, reason: text } : { decision: said }, `the orchestrator ${name} (${lead.id})`, { kind: 'chef', id: lead.id, name });
  return { ok: true, ...(typedNo ? { note: CODEX_NO_NOTE } : {}), ...(arrived ? { arrived } : {}) };
}

/** What a lead is told of an answer not known to have been taken by its worker's CLI: why, and what to do now. */
export function leadToldOf(workerId: string, went: TypedDelivery): string {
  // A call longer than the 10 s, most often: an answer given again would be one too many.
  if (went.unconfirmed) return `Your answer's key was typed, and the worker's CLI has not noted yet what it did with it (${went.why}). Do not answer a second time: Tars types nothing more into that question, and if it still stands, it is answered in its terminal`;
  const next = held.has(workerId)
    ? 'The question is asked again: read it with worker_questions, and answer the one it shows'
    : 'Tars holds no question of this worker now: if it asks again, you are told';
  return `Your answer did not reach the worker: ${went.why ?? 'nothing was typed'}. ${next}`;
}

/** What a lead is told after its no to a codex worker (the Audit's M4 on #926). */
export const CODEX_NO_NOTE = 'Codex stopped its turn: your reason did not reach it. Send it what to do instead with send_message.';

/** The person takes a question back from the lead (agent:keepPermission): the lead can no longer answer it. */
export function keepPermission(agentId: string, fingerprint: unknown): { success: boolean; error?: string } {
  const entry = held.get(agentId);
  if (!entry) {
    toPersonUnheld(agentId);
    return { success: false, error: REFUSALS['no-question'] };
  }
  // The one held now, even when they read another one before it: they want the answer to be theirs.
  toPerson(entry);
  const agent = agents.get(agentId);
  if (agent?.permissionAsk) entry.changed(agent);
  if (fingerprint !== entry.fingerprint) return { success: false, error: REFUSALS['another-question'] };
  return { success: true };
}

/**
 * The questions a lead may answer now, whole, as the JSON its tool returns (worker_questions): every field whole,
 * why the CLI asks, the dialog whole for a CLI whose question is on its screen, and the fingerprint its answer names.
 * Never a question the person took back, never another lead's workers', nothing while the owner's switch is off.
 */
export function questionsForLead(callerId: string | undefined): Array<Record<string, unknown>> {
  if (!callerId || !leadsAnswerWorkers()) return [];
  const out: Array<Record<string, unknown>> = [];
  for (const entry of held.values()) {
    const worker = agents.get(entry.agentId);
    if (!worker || entry.keptByPerson || !mayAnswer(callerId, worker, agents.values())) continue;
    const w = entry.whole;
    out.push({
      workerId: worker.id, workerName: worker.name || worker.id, cli: entry.cli, tool: w.tool, subject: w.subject,
      fields: { ...w.fields }, ...(w.jsonFields.length ? { jsonFields: [...w.jsonFields] } : {}),
      ...(w.reason ? { reason: w.reason } : {}), ...(w.rule ? { rule: w.rule } : {}),
      ...(w.screen ? { screen: w.screen } : {}),
      ...(w.withheld ? { withheld: true, ...(w.withheldWhy ? { withheldWhy: w.withheldWhy } : {}) } : {}),
      answerVia: entry.answerVia, fingerprint: entry.fingerprint, askedAt: w.askedAt, until: w.until,
    });
  }
  return out;
}

/** decidePermission, answered as whether it was taken. */
export function answerPermission(agentId: string, decision: PermissionDecision, by: string, reason?: string, fingerprint?: string): boolean {
  return decidePermission(agentId, decision, by, reason, fingerprint).ok;
}

/** The question held for this agent ends: its session or its turn did, it was stopped or deleted. */
export function dropPermissionAsks(agentId: string): void {
  endedWithTurn.delete(agentId);
  const decided = kept.get(agentId);
  if (decided) { clearTimeout(decided.timer); kept.delete(agentId); }
  const entry = held.get(agentId);
  if (entry) close(agents.get(agentId), entry, { decision: 'ask' }, 'the end of its session or turn, its own dialog, a stop or a removal');
}

/**
 * The question a turn's end took from Tars, for the few seconds its shell hook may still speak of it (BAC-1092): the
 * mod's Stop drops the question, the mod then hands it back to Claude Code, whose shell hook posts a dialog that never
 * stays, and no post ever ends that wait. Every message to the agent waited behind it, for hours.
 */
const endedWithTurn = new Map<string, { sessionId: string; tool: string; fields: Record<string, string>; at: number }>();
/** How long after the turn's end its hook may still post: its curl gives up after 3 s (hooks/permission-request.sh). */
const LATE_ASK_MS = 5_000;

/** The turn of `sessionId` ended: its question is dropped, and kept in mind for its own late post (takeLateAsk). */
export function dropAsksAtTurnEnd(agentId: string, sessionId: string): void {
  const entry = held.get(agentId);
  dropPermissionAsks(agentId);
  persons.delete(agentId);
  if (entry) endedWithTurn.set(agentId, { sessionId, tool: entry.tool, fields: entry.whole.fields, at: Date.now() });
}

/** A turn began: a permission post from now on is about it. */
export function forgetLateAsk(agentId: string): void {
  endedWithTurn.delete(agentId);
}

/**
 * Whether this permission post is the late word of the question the turn's end just dropped, once: the same session,
 * the same tool, and what the hook sends of the call (each field cut) the start of what Tars held. Anything else is a
 * question somebody has to answer.
 */
export function takeLateAsk(agentId: string, sessionId: string, tool: unknown, input: unknown): boolean {
  const late = endedWithTurn.get(agentId);
  if (!late || Date.now() - late.at > LATE_ASK_MS || late.sessionId !== sessionId || late.tool !== tool) return false;
  const sent = Object.entries(input && typeof input === 'object' ? input : {});
  if (sent.some(([field, text]) => typeof text === 'string' && field in late.fields && !late.fields[field].startsWith(text))) return false;
  endedWithTurn.delete(agentId);
  return true;
}

/** The quit: every question goes back to its engine. */
export function endPermissionAsks(): void {
  for (const entry of [...held.values()]) close(agents.get(entry.agentId), entry, { decision: 'ask' }, 'the quit');
}

/** Test seam. */
export function resetPermissionAsks(): void {
  for (const entry of held.values()) clearTimeout(entry.timer);
  for (const entry of kept.values()) clearTimeout(entry.timer);
  held.clear();
  persons.clear();
  kept.clear();
  endedWithTurn.clear();
}
