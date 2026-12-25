import { createHash } from 'crypto';
import type { IPty } from 'node-pty';
import { codexDialogOnScreen, codexDialogWhole, dialogOnScreen } from '../core/terminal-mirror';
import type { AgentWaitingOn } from '../types';
import type { CodexLogged } from './codex-sessions';
import type { HoldOptions, TypedDelivery } from './permission-asks';
import { oneLine } from '../utils/waiting-on';

/**
 * A codex worker's approval, held for its lead and answered by a key (BAC-906, the owner's decision of 17/12, "tout,
 * quel que soit le cli ou le modèle"; services/lead-answers.ts).
 *
 * codex 0.163 to 0.178 says in no file that it waits on an approval, and takes no answer but a key in its dialog (its
 * structured channel is its app-server, which Tars does not run: Tars runs its TUI in a terminal). So, while a codex
 * agent waits on a permission (codex-sessions.ts posts that wait, read off the same screen), its dialog is held whole as
 * the question (codexDialogWhole): the lead reads every row of it, and the person in the window. The answer is typed:
 * - only one of the question's own choices (choicesOf), the one that does what was decided: allow is "this once" (never
 *   "don't ask again", "for this session", "always"); deny is "No, and tell Codex what to do differently", found by its words (the owner's order of 17/12
 *   evening; codex 0.178's command dialog offers no other refusal, measured): codex's turn ends, and the lead sends what
 *   to do instead as a message, which goes in once the turn has ended. Its number, never Esc. A dialog without that
 *   choice (a tool's form, which gives no proof of what it allows and whose only refusal is "Cancel") gets nothing: it
 *   stays the person's;
 * - the screen read again right before: the same dialog, row for row, or nothing is typed, and the new dialog on screen
 *   is held afresh, its lead asked again;
 * - the choice's number, one key, and nothing else: codex 0.178 takes a choice by its number alone, selected and
 *   confirmed at once, and redraws its screen seconds later (measured on 17/12 in the VM: "3" ended the turn and "1" ran
 *   the command with no Enter, the dialog still drawn 2 to 4 s on). The answer is in once the dialog is gone or another
 *   one stands in its place; Enter is never typed, since once the dialog went it would go into codex's field. A digit
 *   is harmless as a character if the dialog went in between.
 * What codex kept of the answer is then read in its session's log (confirmTyped), 10 s in all at most: a refusal is one
 * once codex stopped that turn, an allow once that turn's calls have their output. Otherwise it is typed, not confirmed.
 * A refusal no key could deliver (no safe choice) is not held again for that same dialog.
 * From before that read to after the last key, the terminal's input is held (core/pty-manager.ts holdForAnswer): no key
 * or raw write from the window goes in between, and the read waits for a second without one, so that the dialog read is
 * the one the keys reach (the Audit's M3 on #926).
 * A yes needs a proof that the question was seen whole, from its title to its last choice (unseen, below). With none, the
 * dialog is held withheld: refused, never allowed, and answered in its terminal. Only a command has such a proof, and
 * the proof is of the question on the screen now, never of one answered before it that looks the same (unproven).
 * A question Tars typed a key into takes no other from Tars: still there, it is held for its terminal alone.
 */

const ALLOW = /^(?:Yes, proceed|Yes, just this once)\b/;
const MORE_THAN_ONCE = /don't ask again|for this session|always|remember/i;
/** The one refusal Tars types: codex ends its turn, the lead's message tells it what to do instead. */
const DENY = /^No, and tell Codex what to do differently\b/;
const OPTION = /^(\s*(?:[›>]\s*)?)(\d)\.\s+(.*\S)\s*$/;

/**
 * The question's own choices: the numbered list its dialog ends on, right above its footer, read from its last number
 * up to 1, all at one column. A row further right is the rest of the choice above it. Any other row ends the reading,
 * and a list not read down to 1 is no list: Tars then has no choice to type.
 */
function choicesOf(block: string): Array<{ key: string; words: string; row: number }> {
  const rows = block.split('\n');
  let at = rows.length - 1;
  while (at >= 0 && !OPTION.test(rows[at])) at--;
  if (at < 0 || !/\besc\s+to\s+cancel\b/i.test(rows.slice(at + 1).join(' '))) return [];
  const column = OPTION.exec(rows[at])![1].length;
  const choices: Array<{ key: string; words: string; row: number }> = [];
  for (let next = Number(OPTION.exec(rows[at])![2]); at >= 0; at--) {
    const m = OPTION.exec(rows[at]);
    if (m && m[1].length === column && Number(m[2]) === next) {
      choices.unshift({ key: m[2], words: m[3].trim(), row: at });
      if (--next === 0) return choices;
    } else if (rows[at].search(/\S/) <= column) return [];
  }
  return [];
}

/** The choice of the dialog that does exactly `decision`, by its number, or undefined when it offers none. */
export function optionFor(block: string, decision: 'allow' | 'deny'): { key: string; text: string } | undefined {
  for (const { key, words } of choicesOf(block)) {
    if (decision === 'allow' && ALLOW.test(words) && !MORE_THAN_ONCE.test(words)) return { key, text: words };
    if (decision === 'deny' && DENY.test(words)) return { key, text: words };
  }
  return undefined;
}

const COMMAND_TITLE = 'Would you like to run the following command?';
/** What a screen does not show, or shows as nothing: a command that holds any is not read off one. */
const NOT_SHOWN = /(?![\n\t])\p{C}/u;

/** Whether `rows` are `command` whole and nothing else: each character of it, blanks aside where a row begins or ends. */
function isWhole(rows: string[], command: string): boolean {
  let rest = command;
  for (const row of rows) {
    rest = rest.trimStart();
    if (!rest.startsWith(row)) return false;
    rest = rest.slice(row.length);
  }
  return !rest.trim();
}

/**
 * Why Tars cannot say that the question of `block` was seen whole, or undefined once that is proven: under the title of a
 * command's question, codex's own rows (the environment, the reason), then the command codex logged for the one call
 * that can be asking, whole, then the choices, down to the no that ends them, nothing else in between. Whatever is not
 * that is not proven.
 */
function unseen(block: string, log: CodexLogged | undefined): string | undefined {
  const rows = block.split('\n').map((row) => row.trim());
  const title = [1, 2, 3].find((n) => rows.slice(0, n).join(' ') === COMMAND_TITLE);
  const command = log?.asks;
  const choices = choicesOf(block);
  const last = /^No\b/.test(choices.at(-1)?.words ?? '') ? choices[0].row : undefined;
  if (title && last && command && !NOT_SHOWN.test(command)) {
    const asked = rows.slice(title, last);
    const at = asked.findIndex((row, i) => row.startsWith('$ ') && isWhole([row.slice(2), ...asked.slice(i + 1)], command));
    const above = asked.slice(0, Math.max(at, 0)).join('\n').split(/\n{2,}/).map((part) => part.trim()).filter(Boolean);
    if (at >= 0 && above.every((part) => /^(?:Environment|Reason): /.test(part))) return undefined;
  }
  return /^Would you like to make the following edits\?/.test(rows.slice(0, 3).join(' '))
    ? 'it does not show the edits themselves: answer it in its terminal'
    : 'Tars has no proof that it is whole on the screen: answer it in its terminal';
}

/**
 * Why a yes may not be typed into the question of `block`, first seen at `since`, or undefined. codex shows a question
 * only once the one before is answered, and writes its log a little later: a key typed at the terminal since then may
 * have answered this one, and a log not read since then may name the one before.
 */
function unproven(block: string, log: CodexLogged | undefined, since: number, keyedAt: number): string | undefined {
  if (keyedAt >= since) return 'a key or a click in its terminal may have answered it: answer it in its terminal';
  if (log && log.readAt <= since) return "codex's log was not read since it showed: answer it in its terminal";
  return unseen(block, log);
}

/** The dialog without its mark: which choice is marked aside, the same dialog. */
const unmarked = (block: string) => block.split('\n').map((row) => row.replace(/^(\s*)[›>](\s?)/, '$1 $2')).join('\n');
/** What a question says, its mark and its layout aside: codex draws it again when its terminal is resized. */
const wordsOf = (block: string) => unmarked(block).replace(/\s+/g, '');
/** How long an answer takes at most, from its read of the screen to what Tars says of it. */
const ANSWER_MS = 10_000;
/** How many waits codex gets to take the key and redraw: 2 to 4 s measured on 0.178 (17/12), 8 s at 500 ms each. */
const TAKEN_WAITS = 16;
const HALF_SECOND = () => new Promise<void>((r) => setTimeout(r, 500));

/**
 * The terminal's input held while an answer is typed (core/pty-manager.ts holdForAnswer). `release(typed)`: once Tars
 * typed a key, the keys held are dropped (the Audit's N1 on #926) and their count returned, for the person to be told.
 */
export type InputHold = { release: (typed: boolean) => number; quietFor: () => number };
/** How long no key from the window must have come before the dialog is read and answered. */
const QUIET_MS = 1000;

/** Types `decision` into the codex dialog `held`, as said above; nothing once `refused` says why not. Never throws. */
export async function typeAnswer(
  pty: IPty | undefined, held: string, decision: 'allow' | 'deny', wait: () => Promise<void> = HALF_SECOND,
  holdInput?: (pty: IPty) => InputHold | undefined, refused?: () => string | undefined,
): Promise<TypedDelivery> {
  const choice = optionFor(held, decision);
  if (!choice) return { delivered: 'not-delivered', why: `codex offers no choice that ${decision === 'allow' ? 'allows this call once' : 'refuses this call and goes on'}: nothing was typed` };
  if (!pty) return { delivered: 'not-delivered', why: 'its terminal is gone: nothing was typed' };
  const hold = holdInput?.(pty);
  if (holdInput && !hold) return { delivered: 'not-delivered', why: 'another answer was being typed into its terminal: nothing was typed' };
  let typed = false;
  let result: TypedDelivery = { delivered: 'not-delivered', why: 'nothing was typed' };
  try {
    // A key the window sent just before is in the screen read: at most four waits, the keys sent meanwhile held.
    for (let i = 0; hold && hold.quietFor() < QUIET_MS && i < 4; i++) await wait();
    if (hold && hold.quietFor() < QUIET_MS) return { delivered: 'not-delivered', why: 'keys kept coming from the window: nothing was typed' };
    result = await typeInto(pty, held, choice, wait, () => { typed = true; }, refused);
  } finally {
    // Once a key went in, what the window held would go into what codex shows next: dropped, and counted.
    const dropped = hold?.release(typed) ?? 0;
    if (typed && dropped > 0) result = { ...result, dropped };
  }
  return result;
}

async function typeInto(
  pty: IPty, held: string, choice: { key: string; text: string }, wait: () => Promise<void>, typedOne: () => void,
  refused?: () => string | undefined,
): Promise<TypedDelivery> {
  if (codexDialogWhole(pty) !== held) return { delivered: 'not-delivered', why: 'the dialog on its screen had changed: nothing was typed' };
  const why = refused?.();
  if (why) return { delivered: 'not-delivered', why: `nothing was typed: ${why}` };
  try {
    pty.write(choice.key);
    typedOne();
    for (let i = 0; i < TAKEN_WAITS; i++) {
      await wait();
      const now = codexDialogWhole(pty);
      if (now === undefined || unmarked(now) !== unmarked(held)) return { delivered: 'typed' };
    }
    return { delivered: 'not-delivered', unconfirmed: true, why: `${choice.key} ("${choice.text}") was typed, and codex's dialog was still on its screen 8 s on` };
  } catch (err) {
    return { delivered: 'not-delivered', why: `its terminal could not be written to: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * What codex did with the key typed, from its session's log: the turn that asked, in that session, and no other. Looked
 * at while `more`; with no word of it by then, the answer is typed and not confirmed, neither taken nor refused.
 */
export async function confirmTyped(
  typed: TypedDelivery, decision: 'allow' | 'deny', before: CodexLogged | undefined, logged: () => CodexLogged | undefined,
  more: () => boolean, wait: () => Promise<void> = HALF_SECOND,
): Promise<TypedDelivery> {
  const { dropped } = typed;
  const said = (went: TypedDelivery): TypedDelivery => ({ ...went, ...(dropped ? { dropped } : {}) });
  for (;;) {
    const now = logged();
    if (before?.turn && now?.session === before.session) {
      const stopped = now.stopped === before.turn;
      const ended = now.ended === before.turn;
      const same = now.turn === before.turn;
      const output = same && now.outputs > before.outputs;
      if (decision === 'deny' ? stopped : !stopped && before.open > 0 && output && now.open === 0) return said({ delivered: 'typed' });
      if (stopped) return said({ delivered: 'not-delivered', why: 'codex stopped its turn instead' });
      // A no stops the turn: with an output instead, once codex had the time to stop it, the command may have run.
      if (decision === 'deny' && output && (ended || !more())) return said({ delivered: 'not-delivered', why: 'codex went on with its turn instead, and a call of it gave its output: the command may have run' });
      if (ended && !output && (same || decision === 'deny')) return said({ delivered: 'not-delivered', why: 'codex went on with its turn instead' });
    }
    if (!more()) break;
    await wait();
  }
  return said({ delivered: 'typed', unconfirmed: true, why: `typed, not confirmed: within 10 s, codex's log did not say ${decision === 'deny' ? 'that its turn stopped' : 'what the call gave, which a long one says at its end'}` });
}

export type ScreenQuestion = {
  tool: string; toolUseId: string; fields: Record<string, string>; waitingOn: AgentWaitingOn;
  /** Not proven whole on the screen: refused, never allowed (unseen). */
  withheld?: true; withheldWhy?: string; notAllowedBecause?: string;
};
type ScreenAgent = { id: string; provider?: string; status: string; waitingReason?: string };
export interface ScreenQuestionsDeps {
  agents: () => Iterable<ScreenAgent>;
  ptyOf: (agentId: string) => IPty | undefined;
  /** holdPermissionAsk, for this agent (main.ts). */
  hold: (agent: ScreenAgent, question: ScreenQuestion, opts: HoldOptions) => void;
  /** dropPermissionAsks: the dialog went, answered at the terminal or ended. */
  drop: (agentId: string) => void;
  /** What codex logged of the agent's turn (codex-sessions.ts loggedOf): what proves a question whole, and confirms an answer typed. */
  logged?: (agentId: string) => CodexLogged | undefined;
  /** When the window last typed into a terminal (core/pty-manager.ts windowKeyAt): what may have answered its question. */
  keyedAt?: (pty: IPty) => number;
  /** The terminal's input held while an answer is typed (core/pty-manager.ts holdForAnswer). */
  holdInput?: (pty: IPty) => InputHold | undefined;
  /** The person's keys dropped because Tars typed an answer meanwhile (N1): the person is told how many. */
  tellDropped?: (agentId: string, count: number) => void;
}

/** The looks taken at a dialog, one a second, before it is held: codex's log, read every second too, then says what asks. */
const LOOKS = 3;
/** `since`: the first look at that question (wordsOf). */
const looked = new Map<string, { block: string; looks: number; since: number }>();
/** The dialog held for each agent, and the dialogs no key could refuse, per agent. */
const held = new Map<string, string>();
const stuck = new Map<string, Set<string>>();
/** The question Tars last typed a key into, per agent (wordsOf), until none is on the screen. */
const spent = new Map<string, string>();
/** The agents an answer is being typed into: their screen moves under the keys, and is no new question. */
const delivering = new Set<string>();

/** One look at every codex agent's screen. */
export function screenQuestionsPass(deps: ScreenQuestionsDeps): void {
  for (const agent of deps.agents()) {
    if (agent.provider !== 'codex' || delivering.has(agent.id)) continue;
    const pty = deps.ptyOf(agent.id);
    const block = pty ? codexDialogWhole(pty) : undefined;
    if (!block) {
      looked.delete(agent.id);
      // Out of sight is not answered: a terminal too short for it hides it, and it stays held until codex's field is back.
      if (held.has(agent.id) && !dialogOnScreen(pty)) {
        held.delete(agent.id);
        stuck.delete(agent.id);
        spent.delete(agent.id);
        deps.drop(agent.id);
      }
      continue;
    }
    // A codex waiting on a permission (codex-sessions.ts posts it, its turn open), or one whose dialog Tars already
    // follows: a dialog that replaced the one held, which codex-sessions does not post again.
    if (!held.has(agent.id) && (agent.status !== 'waiting' || agent.waitingReason !== 'permission')) continue;
    if (held.get(agent.id) === block || stuck.get(agent.id)?.has(block)) continue;
    const log = deps.logged?.(agent.id);
    const look = looked.get(agent.id);
    const looks = look?.block === block ? look.looks + 1 : 1;
    const since = look && wordsOf(look.block) === wordsOf(block) ? look.since : Date.now();
    looked.set(agent.id, { block, looks, since });
    if (log && looks < LOOKS) continue;
    held.set(agent.id, block);
    const title = codexDialogOnScreen(pty) ?? 'codex asks';
    console.log(`[screen-questions] ${agent.id}: codex's dialog held for its orchestrator or the person: ${oneLine(title)}`);
    const taken = spent.get(agent.id) === wordsOf(block);
    const proof = () => unproven(block, deps.logged?.(agent.id), since, deps.keyedAt?.(deps.ptyOf(agent.id)!) ?? 0);
    const why = taken ? 'an answer was already typed into it: answer it in its terminal' : proof();
    deps.hold(agent, {
      tool: 'codex',
      toolUseId: `screen-${createHash('sha256').update(block).digest('hex').slice(0, 16)}`,
      fields: { dialog: block },
      waitingOn: { kind: 'permission', text: oneLine(title) },
      ...(why ? { withheld: true as const, withheldWhy: `dialog: ${why}`, notAllowedBecause: why } : {}),
    }, {
      cli: 'codex', answerVia: 'typed', screen: block,
      offers: (decision) => !taken && !!optionFor(block, decision),
      deliver: async (decision, stopped) => {
        const until = Date.now() + ANSWER_MS;
        const before = deps.logged?.(agent.id);
        delivering.add(agent.id);
        let typed: TypedDelivery;
        try {
          typed = await typeAnswer(deps.ptyOf(agent.id), block, decision, undefined, deps.holdInput,
            () => stopped?.() ?? (decision === 'allow' ? proof() : undefined));
        } finally {
          delivering.delete(agent.id);
        }
        if (typed.dropped) deps.tellDropped?.(agent.id, typed.dropped);
        if (typed.delivered === 'not-delivered' && !optionFor(block, decision)) {
          const set = stuck.get(agent.id) ?? new Set<string>();
          set.add(block);
          stuck.set(agent.id, set);
        }
        if (typed.delivered === 'typed' || typed.unconfirmed) {
          spent.set(agent.id, wordsOf(block));
          if (deps.logged) typed = await confirmTyped(typed, decision, before, () => deps.logged!(agent.id), () => Date.now() < until);
        }
        // If that same dialog still stands, or one that looks the same, the next pass holds it afresh.
        if (held.get(agent.id) === block) held.set(agent.id, '');
        return typed;
      },
    });
  }
}

/** Every second, while Tars runs (main.ts). */
export function startScreenQuestions(deps: ScreenQuestionsDeps): () => void {
  const timer = setInterval(() => {
    try { screenQuestionsPass(deps); } catch (err) { console.warn('[screen-questions] a pass failed:', err); }
  }, 1000);
  timer.unref?.();
  return () => clearInterval(timer);
}

/** Test seam. */
export function resetScreenQuestions(): void {
  looked.clear();
  held.clear();
  stuck.clear();
  spent.clear();
  delivering.clear();
}
