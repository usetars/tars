import type { AgentStatus, PermissionDecisionEntry } from '@/types/electron';
import { flat } from '@/lib/stop-line';

/**
 * What the window reads of a worker's permission question its lead may answer, and of the register of decisions
 * (BAC-906, 2.1.0; the owner's decision of 17/12: a worker's lead answers any question, on every CLI, and the
 * person's answer always wins; in 2.1.0, main holds them for a lead in bypass on Claude Code, Qwen Code and Codex). Frames: `Permission asked of Tars · its lead answers` and `... · new interface, its
 * lead answers` in design/tars-redesign.pen. Its failures are listed, and pinned, in
 * __tests__/lib/permission-decisions.test.ts.
 */

/** The owner's switches a decision can name, in the words Settings gives them. */
export const OWNER_SWITCH_NAMES: Record<string, string> = {
  chromeActsWithoutAsking: 'Claude in Chrome acts without asking',
  leadsAnswerWorkers: 'Orchestrators answer their agents\' questions',
};

export interface DecisionLine {
  word: 'allowed' | 'denied';
  /** "Bash · npm test", or the tool alone. */
  what: string;
  /** "by Orchestrator", "by Orchestrator · <its reason>", "by you", "nobody answered in 30 min" (": left to you" when it reached nothing), "by the switch ...". */
  who: string;
  /** "reached claude by its hook", "typed at codex's dialog", "not delivered · <why>". */
  delivered: string;
  /** Not delivered: said in the waiting ink, the word too (the CLI never took it). */
  late: boolean;
  /** "14:03" today, "16 Dec 23:58" another day, '' for a time that does not parse. */
  at: string;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad = (n: number) => String(n).padStart(2, '0');

function shortTime(iso: string, now: Date): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const today = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  if (today) return time;
  return `${d.getDate()} ${MONTHS[d.getMonth()]}${d.getFullYear() === now.getFullYear() ? '' : ` ${d.getFullYear()}`} ${time}`;
}

/** A lead's name as a row says it; an empty one is "its orchestrator". */
const leadName = (name: string | undefined) => flat(name) || 'its orchestrator';

function who(e: PermissionDecisionEntry): string {
  const by = e.by;
  switch (by.kind) {
    case 'chef': {
      const reason = flat(e.reason);
      return `by ${leadName(by.name)}${reason ? ` · ${reason}` : ''}`;
    }
    case 'person':
      return 'by you';
    case 'delay': {
      const said = Number.isInteger(by.minutes) && by.minutes > 0 ? `nobody answered in ${by.minutes} min` : 'nobody answered in time';
      // A delay that reached nothing (codex: it types nothing, the worker still waits at its dialog for the person).
      return e.delivered === 'not-delivered' ? `${said}: left to you` : said;
    }
    case 'owner-switch': {
      const name = flat(by.name);
      return name ? `by the switch ${OWNER_SWITCH_NAMES[name] ?? name}` : 'by an owner switch';
    }
  }
}

export function decisionLine(e: PermissionDecisionEntry, now = new Date()): DecisionLine {
  const tool = flat(e.tool);
  const subject = flat(e.subject);
  const cli = flat(e.cli) || 'the CLI';
  const late = e.delivered === 'not-delivered';
  const why = flat(e.deliveredWhy);
  return {
    word: e.decision === 'allow' ? 'allowed' : 'denied',
    what: subject ? `${tool} · ${subject}` : tool,
    who: who(e),
    delivered: late ? (why ? `not delivered · ${why}` : 'not delivered') : e.delivered === 'typed' ? (why ? 'typed, not confirmed' : `typed at ${cli}'s dialog`) : `reached ${cli} by its hook`,
    late,
    at: shortTime(e.at, now),
  };
}

/** The list with one more decision: one agent's when `agentId` is given, each once, newest first, at most `limit`. */
export function addDecision(
  list: PermissionDecisionEntry[],
  entry: PermissionDecisionEntry,
  opts: { agentId?: string; limit: number },
): PermissionDecisionEntry[] {
  if (opts.agentId && entry.agentId !== opts.agentId) return list;
  if (list.some(e => e.id === entry.id)) return list;
  const time = (e: PermissionDecisionEntry) => {
    const t = new Date(e.at).getTime();
    return Number.isNaN(t) ? 0 : t;
  };
  return [...list, entry].sort((a, b) => time(b) - time(a)).slice(0, opts.limit);
}

export interface LeadNote {
  /** "Orchestrator answers" while the lead holds it, "taken back" once the person kept it. */
  label: string;
  kept: boolean;
  /** The lead's name, flattened ("its orchestrator" for none). */
  name: string;
}

/** The lead's line on a question, or null when only the person answers it. */
export function leadNote(ask: AgentStatus['permissionAsk'] | undefined): LeadNote | null {
  if (!ask?.chef) return null;
  const name = leadName(ask.chef.name);
  const kept = ask.keptByPerson === true;
  return { label: kept ? 'taken back' : `${name} answers`, kept, name };
}

/** What hides, turns or reorders text within a dialog's line (a tab excepted): shown as U+FFFD, never as nothing. */
const SCREEN_HIDDEN = /(?!\t)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu;

/**
 * A typed question's dialog (`permissionAsk.screen`, codex, Antigravity, OpenCode), line by line, as the screen showed
 * it: every space kept for a fixed-width font, CR LF and CR read as one break, a hidden character as U+FFFD, and the
 * blank lines at its end dropped. It is the question decided: shown whole, never cut.
 */
export function screenLines(screen: string | undefined): string[] {
  const lines = (screen ?? '').split(/\r\n|\r|\n/).map(l => l.replace(SCREEN_HIDDEN, '�'));
  while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
  return lines;
}
