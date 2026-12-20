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
 * only question is on its screen (codex, grok, Antigravity, OpenCode), typed at its dialog by `deliver`, which reads the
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
export type TypedDelivery = { delivered: 'typed' | 'not-delivered'; why?: string; /** The person's keys dropped meanwhile (N1). */ dropped?: number };

/** Where a question came from and how its answer goes back: the CLI's hook (the default), or typed at its dialog. */
export type HoldOptions = {
  /** The worker's provider id, for the register: claude by default. */
  cli?: string;
  answerVia?: 'hook' | 'typed';
  /** For a typed answer: the dialog whole, as the screen shows it. */
  screen?: string;
  /** For a typed answer: types the CLI's own choice for this decision, the screen read again first. */
  deliver?: (decision: 'allow' | 'deny') => TypedDelivery | Promise<TypedDelivery>;
  /** For a typed answer: at the delay Tars types the refusal and records it (grok), instead of leaving the question
   *  at the worker's terminal for the person (codex, the owner's order of 17/12 evening). */
  refuseAtDelay?: boolean;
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
  agent: AgentStatus;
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
  timer?: ReturnType<typeof setTimeout>;
  /** How long the question is held before the delay refuses it, and when that is due. */
  holdMs: number;
  deadline: number;
  /** Why Tars could not allow it itself, said with the refusal at the delay. */
  notAllowedBecause?: string;
  /** Tells the window and the watchers, at the question and at its end. */
  changed: (agent: AgentStatus) => void;
  /** Its content withheld: the window cannot allow it. */
  withheld: boolean;
  cli: string;
  answerVia: 'hook' | 'typed';
  deliver?: (decision: 'allow' | 'deny') => TypedDelivery | Promise<TypedDelivery>;
  /** At the delay, Tars types the refusal into the dialog and writes it as decided (grok). */
  refuseAtDelay: boolean;
  /** The person took it back: no lead answers it. */
  keptByPerson: boolean;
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
/** A decision no ask was waiting for, kept for the next ask of that very call. */
const kept = new Map<string, { toolUseId: string; fingerprint: string; answer: PermissionAnswer; timer: ReturnType<typeof setTimeout> }>();

function writeDecision(
  agent: AgentStatus | undefined, entry: Held, decision: 'allow' | 'deny', answer: PermissionAnswer, by: string,
  who: PermissionDecisionEntry['by'], typed?: TypedDelivery,
): void {
  recordDecision({
    // Masked, as permissions.log is (the Audit's L2 on #926): the window shows it, and the lead's question tool has it whole.
    agentId: entry.agentId, agentName: agent?.name || entry.agentId, cli: entry.cli, tool: entry.tool, subject: redactSecrets(entry.subject),
    fingerprint: entry.fingerprint, decision, by: who,
    ...(answer.reason ? { reason: answer.reason } : {}),
    delivered: typed ? typed.delivered : 'hook',
    ...(typed?.why ? { deliveredWhy: typed.why } : {}),
  });
}

function close(
  agent: AgentStatus | undefined, entry: Held, answer: PermissionAnswer, by: string, who?: PermissionDecisionEntry['by'], typed?: TypedDelivery,
): void {
  clearTimeout(entry.timer);
  logPermission(agent, entry.agentId, entry.tool, answer.decision === 'ask' ? 'back to its dialog' : answer.decision, by, entry.subject);
  if (held.get(entry.agentId) === entry) held.delete(entry.agentId);
  // A decision, whoever made it, goes to the register; a typed one is typed first, the screen read again.
  if (who && answer.decision !== 'ask') {
    const decision = answer.decision;
    if (entry.answerVia !== 'typed') writeDecision(agent, entry, decision, answer, by, who);
    else if (!entry.deliver) writeDecision(agent, entry, decision, answer, by, who, { delivered: 'not-delivered', why: 'nothing could type it' });
    // The delay types nothing into a CLI's dialog (the owner's order of 17/12 evening): the question stays at the
    // terminal, the person's, and nothing was decided, so nothing is written as decided (the Audit's L8 on #926).
    // A CLI whose card Tars refuses at the delay (grok, BAC-914) has its refusal typed and written as decided.
    else if (who.kind === 'delay' && !entry.refuseAtDelay) { /* nothing decided */ }
    // Written once the keys are typed, or once Tars knows it typed nothing.
    else if (typed) writeDecision(agent, entry, decision, answer, by, who, typed);
    else {
      Promise.resolve().then(() => entry.deliver!(decision)).then(
        (result) => writeDecision(agent, entry, decision, answer, by, who, result),
        (err) => writeDecision(agent, entry, decision, answer, by, who, { delivered: 'not-delivered', why: String(err) }),
      );
    }
  }
  const decided: PermissionAnswer = answer.decision === 'ask' ? answer : { ...answer, fingerprint: entry.fingerprint };
  if (entry.waiters.size === 0) {
    const timer = setTimeout(() => kept.delete(entry.agentId), ANSWER_KEPT_MS);
    kept.set(entry.agentId, { toolUseId: entry.toolUseId, fingerprint: entry.fingerprint, answer: decided, timer });
  }
  for (const waiter of entry.waiters) waiter(decided);
  entry.waiters.clear();
  // Every end is the window's news, the ones that come by themselves too:
  // the bound, a new session, the turn's end, a dialog shown anyway, the quit.
  if (agent) {
    agent.permissionAsk = undefined;
    entry.changed(agent);
  }
}

/** How long a typed delivery that did not land waits before the delay tries again. */
const DELIVERY_RETRY_MS = 60_000;

/** Arms the delay's timer for this question. */
function armDelay(entry: Held, delayMs: number): void {
  clearTimeout(entry.timer);
  entry.timer = setTimeout(() => { void delayRefusal(entry); }, delayMs);
}

/** A typed answer that did not land leaves the question held; its timer is armed again so the card is never left alone. */
function rearmAfterFailure(entry: Held): void {
  if (held.get(entry.agentId) !== entry) return;
  const left = entry.deadline - Date.now();
  const wait = left > 0 ? Math.min(entry.holdMs, Math.max(1000, left)) : Math.min(entry.holdMs, DELIVERY_RETRY_MS);
  armDelay(entry, wait);
}

/**
 * Applies a decision: a typed one is delivered first, and only once its key landed does the worker run again and the
 * question close. A key that did not land keeps the question held (its timer re-armed) and records the attempt as
 * not-delivered; the caller tells the lead so, never that Grok cancelled a turn no key reached.
 */
async function settleDecision(
  agent: AgentStatus | undefined, entry: Held, answer: PermissionAnswer, by: string, who: PermissionDecisionEntry['by'],
): Promise<TypedDelivery | undefined> {
  const decision = answer.decision;
  if (decision === 'ask') {
    close(agent, entry, answer, by, who);
    return undefined;
  }
  if (entry.answerVia !== 'typed') {
    if (agent) running(agent);
    close(agent, entry, answer, by, who);
    return undefined;
  }
  if (!entry.deliver) {
    if (agent) running(agent);
    close(agent, entry, answer, by, who);
    return { delivered: 'not-delivered', why: 'nothing could type it' };
  }
  if (who.kind === 'delay' && !entry.refuseAtDelay) {
    close(agent, entry, answer, by, who);
    return undefined;
  }
  clearTimeout(entry.timer);
  let typed: TypedDelivery;
  try {
    typed = await entry.deliver(decision);
  } catch (err) {
    typed = { delivered: 'not-delivered', why: err instanceof Error ? err.message : String(err) };
  }
  if (typed.delivered === 'typed') {
    if (agent) running(agent);
    close(agent, entry, answer, by, who, typed);
    return typed;
  }
  writeDecision(agent, entry, decision, answer, by, who, typed);
  rearmAfterFailure(entry);
  return typed;
}

/** The delay's refusal of one question: a typed refusal is announced only once its key landed. */
async function delayRefusal(entry: Held): Promise<void> {
  if (held.get(entry.agentId) !== entry) return;
  const agent = entry.agent;
  const minutes = Math.round(entry.holdMs / 60_000);
  const refuses = entry.answerVia === 'typed' && entry.refuseAtDelay;
  const why = entry.notAllowedBecause ? ` Tars could not allow it itself: ${entry.notAllowedBecause}.` : '';
  const lead = entry.keptByPerson ? undefined : chefOf(agent, agents.values());
  const answer: PermissionAnswer = { decision: 'deny', reason: expiredReason(minutes) + why };
  const by = `the delay (${minutes} minute${minutes === 1 ? '' : 's'})`;
  const typed = await settleDecision(agent, entry, answer, by, { kind: 'delay', minutes });
  if (typed && typed.delivered !== 'typed') return;
  try { notices.expired?.(agent, lead, entry.subject, entry.answerVia === 'typed' && !refuses); } catch (err) { console.warn('[permission] the notice of a refusal at the delay failed:', err); }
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
    if (decided.toolUseId === question.toolUseId && decided.fingerprint === fingerprint) return Promise.resolve(decided.answer);
  }
  const current = held.get(agent.id);
  if (current && current.toolUseId === question.toolUseId && current.fingerprint === fingerprint) return waitOn(current, pollMs);
  // A question still held is about another call, or about this call's id
  // with other fields: one its engine gave up on, or a post that was not the
  // mod's. It goes back to its dialog, and this one is shown afresh.
  if (current) close(agent, current, { decision: 'ask' }, 'its engine, which asked about another call');

  const minutes = Math.round(holdMs / 60_000);
  const askedAt = new Date();
  const until = new Date(askedAt.getTime() + holdMs).toISOString();
  const view = viewOf(question.fields);
  const viewSubject = subjectOf(question.tool, view.fields);
  const jsonFields = [...(question.jsonFields ?? [])].sort();
  const entry: Held = {
    agent,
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
    holdMs,
    deadline: askedAt.getTime() + holdMs,
    notAllowedBecause: question.notAllowedBecause,
    // Unanswered: refused, with what the agent can do instead, and it runs on.
    // Never back to the dialog, where nobody may answer until morning.
    timer: undefined,
    changed,
    withheld: question.withheld === true,
    cli: opts.cli ?? agent.provider ?? 'claude',
    answerVia: opts.answerVia ?? 'hook',
    ...(opts.deliver ? { deliver: opts.deliver } : {}),
    refuseAtDelay: opts.refuseAtDelay === true,
    keptByPerson: false,
  };
  armDelay(entry, holdMs);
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
  };
  // The lead it is shown to, while the owner's switch is on (lead-answers.ts).
  const lead = chefOf(agent, agents.values());
  if (lead) agent.permissionAsk.chef = lead;
  agent.lastActivity = askedAt.toISOString();
  console.log(`[permission] ${agent.name || agent.id} asks Tars: ${question.tool}${question.waitingOn ? ` ${question.waitingOn.text}` : ''}`);
  const wait = waitOn(entry, pollMs);
  changed(agent);
  if (lead) {
    try { notices.askedLead?.(agent, lead); } catch (err) { console.warn('[permission] the notice to the orchestrator failed:', err); }
  }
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

/**
 * The window's answer to the agent's held question: allow or deny decide the
 * call and the agent runs on; ask hands it back to the terminal's dialog. The
 * window is told through the question's own `changed`. `fingerprint`, the one
 * the window read (approve-everywhere): an answer naming another question's
 * changes nothing, and every allow names it (the Audit's M1 on #588: an allow
 * with none landed on a question asked between the read and the click). A deny
 * or an ask may come without one. Refused, nothing changed, with why.
 */
export function decidePermission(
  agentId: string, decision: PermissionDecision, by: string, reason?: string, fingerprint?: string,
): { ok: true } | { ok: false; code: PermissionRefusal; error: string } {
  const refuse = (code: PermissionRefusal) => ({ ok: false as const, code, error: REFUSALS[code] });
  if (decision !== 'allow' && decision !== 'deny' && decision !== 'ask') return refuse('not-a-decision');
  const entry = held.get(agentId);
  if (!entry) return refuse('no-question');
  const named = typeof fingerprint === 'string' ? fingerprint : undefined;
  if (named !== undefined && named !== entry.fingerprint) return refuse('another-question');
  // Content the window never showed is never allowed from it: refused, or handed back to the dialog.
  if (decision === 'allow' && entry.withheld) return refuse('withheld');
  if (decision === 'allow' && named === undefined) return refuse('read-first');
  const agent = agents.get(agentId);
  if (agent && decision !== 'ask') running(agent);
  const text = reasonFor(decision, by, reason);
  close(agent, entry, text ? { decision, reason: text } : { decision }, by, { kind: 'person' });
  return { ok: true };
}

/** Why a lead's answer changed nothing (api-routes/lead-routes.ts), each with the status the route answers. */
export type LeadRefusal = 'switch-off' | 'not-your-worker' | 'no-question' | 'another-question' | 'kept-by-person' | 'withheld' | 'not-a-decision' | 'not-delivered';
const LEAD_REFUSALS: Record<LeadRefusal, { status: number; error: string }> = {
  'switch-off': { status: 403, error: "The owner turned off orchestrators answering their workers' questions: only the person answers, in Tars's window" },
  'not-your-worker': { status: 403, error: "Only this worker's orchestrator answers its questions: its project's orchestrator, or the agent with an orchestrator's powers in that project that handed it its task" },
  'no-question': { status: 409, error: 'Tars holds no question for this worker now: it was answered, it ended, or it was refused at the delay' },
  'another-question': { status: 409, error: 'This fingerprint is not the question held for this worker: read it again with worker_questions, and answer the one it shows' },
  'kept-by-person': { status: 409, error: 'The person took this question back in the window: it is theirs to answer' },
  'withheld': { status: 409, error: 'Tars could not receive this question whole, so nobody can allow it from Tars: deny it, or leave it to the person at the terminal' },
  'not-a-decision': { status: 400, error: 'An answer is allow or deny, for one question named by its fingerprint, and nothing else: no "always", no changed input' },
  'not-delivered': { status: 502, error: 'Tars could not type your answer at the dialog: the question is still held and the worker still waits. Answer it again, or let the person answer at its terminal' },
};

/**
 * A lead's answer to its worker's question (BAC-906): the caller is the agent its token names, never a header; it has
 * to be this worker's lead in the fleet now, the owner's switch on, the question the one held now (its fingerprint,
 * required), not taken back by the person, and the decision allow or deny. A withheld question may be denied, never
 * allowed: the lead never saw it whole either.
 */
export async function leadDecides(
  callerId: string | undefined, workerId: string, decision: unknown, fingerprint: unknown, reason?: unknown,
): Promise<{ ok: true; note?: string } | { ok: false; code: LeadRefusal; status: number; error: string }> {
  const refuse = (code: LeadRefusal) => ({ ok: false as const, code, ...LEAD_REFUSALS[code] });
  const said: 'allow' | 'deny' | undefined = decision === 'allow' ? 'allow' : decision === 'deny' ? 'deny' : undefined;
  if (!said) return refuse('not-a-decision');
  if (!leadsAnswerWorkers()) return refuse('switch-off');
  const worker = agents.get(workerId);
  const lead = callerId ? agents.get(callerId) : undefined;
  if (!worker || !lead || !mayAnswer(lead.id, worker, agents.values())) return refuse('not-your-worker');
  const entry = held.get(workerId);
  if (!entry) return refuse('no-question');
  if (typeof fingerprint !== 'string' || fingerprint !== entry.fingerprint) return refuse('another-question');
  if (entry.keptByPerson) return refuse('kept-by-person');
  if (said === 'allow' && entry.withheld) return refuse('withheld');
  const name = lead.name || lead.id;
  const text = reasonFor(said, `Your orchestrator "${name}"`, typeof reason === 'string' ? reason : undefined);
  const typed = await settleDecision(worker, entry, text ? { decision: said, reason: text } : { decision: said }, `the orchestrator ${name} (${lead.id})`, { kind: 'chef', id: lead.id, name });
  if (typed && typed.delivered !== 'typed') return refuse('not-delivered');
  // A no typed at codex's dialog is "No, and tell Codex what to do differently": the turn ends there, and the lead's
  // reason never reaches the worker. The lead is told, and what to do (the Audit's M4 on #926).
  const typedNo = said === 'deny' && entry.answerVia === 'typed';
  return typedNo ? { ok: true, note: entry.cli === 'grok' ? GROK_NO_NOTE : CODEX_NO_NOTE } : { ok: true };
}

/** What a lead is told after its no to a codex worker (the Audit's M4 on #926). */
export const CODEX_NO_NOTE = 'Codex stopped its turn: your reason did not reach it. Send it what to do instead with send_message.';

/** What a lead is told after its no to a grok worker (BAC-914): key 4 cancels grok's turn, and the reason never reaches it. */
export const GROK_NO_NOTE = 'Grok cancelled its turn: your reason did not reach it. Send it what to do instead with send_message.';

/** The person takes a question back from the lead (agent:keepPermission): the lead can no longer answer it. */
export function keepPermission(agentId: string, fingerprint: unknown): { success: boolean; error?: string } {
  const entry = held.get(agentId);
  if (!entry) return { success: false, error: REFUSALS['no-question'] };
  if (fingerprint !== entry.fingerprint) return { success: false, error: REFUSALS['another-question'] };
  entry.keptByPerson = true;
  const agent = agents.get(agentId);
  if (agent?.permissionAsk) {
    agent.permissionAsk.keptByPerson = true;
    entry.changed(agent);
  }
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
  const decided = kept.get(agentId);
  if (decided) { clearTimeout(decided.timer); kept.delete(agentId); }
  const entry = held.get(agentId);
  if (entry) close(agents.get(agentId), entry, { decision: 'ask' }, 'the end of its session or turn, its own dialog, a stop or a removal');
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
  kept.clear();
}
