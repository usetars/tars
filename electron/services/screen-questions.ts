import { createHash } from 'crypto';
import type { IPty } from 'node-pty';
import {
  codexDialogCut, codexDialogOnScreen, codexDialogWhole,
  grokDialogCut, grokDialogOnScreen, grokDialogWhole,
} from '../core/terminal-mirror';
import type { AgentWaitingOn } from '../types';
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
 * - only the choice that does what was decided: allow is "this once" (never "don't ask again", "for this session",
 *   "always"); deny is "No, and tell Codex what to do differently", found by its words (the owner's order of 17/12
 *   evening; codex 0.178's command dialog offers no other refusal, measured): codex's turn ends, and the lead sends what
 *   to do instead as a message, which goes in once the turn has ended. Its number, never Esc. A dialog without that
 *   choice (a tool's form, whose only refusal is "Cancel") gets nothing on a refusal: it stays the person's;
 * - the screen read again right before: the same dialog, row for row, or nothing is typed, and the new dialog on screen
 *   is held afresh, its lead asked again;
 * - the choice's number, one key, and nothing else: codex 0.178 takes a choice by its number alone, selected and
 *   confirmed at once, and redraws its screen seconds later (measured on 17/12 in the VM: "3" ended the turn and "1" ran
 *   the command with no Enter, the dialog still drawn 2 to 4 s on). The answer is in once the dialog is gone or another
 *   one stands in its place; Enter is never typed, since once the dialog went it would go into codex's field. A digit
 *   is harmless as a character if the dialog went in between.
 * A refusal no key could deliver (no safe choice) is not held again for that same dialog.
 * From before that read to after the last key, the terminal's input is held (core/pty-manager.ts holdForAnswer): no key
 * or raw write from the window goes in between, and the read waits for a second without one, so that the dialog read is
 * the one the keys reach (the Audit's M3 on #926). A dialog that is not whole on the screen (shortened, or cut at its
 * top) is held withheld: refused, never allowed (its L3).
 */

const ALLOW = /^(?:Yes, proceed|Yes, just this once|Allow)\b/;
const MORE_THAN_ONCE = /don't ask again|for this session|always|remember/i;
/** The one refusal Tars types: codex ends its turn, the lead's message tells it what to do instead. */
const DENY = /^No, and tell Codex what to do differently\b/;
const OPTION = /^\s*(?:[›>]\s*)?(\d)\.\s+(.*\S)\s*$/;
/** grok's own choices: `3 (●) Yes`, `4 (○) No, reject (type to add feedback)` (grok 2.0.21, measured on 17/12). */
const GROK_OPTION = /^(?:[┃│|]\s*)?(\d+)\s+\([○●◯◉]\)\s+(.*?)(?:\s*[┃│|])?$/;

/** The CLIs whose permission question is answered by a key at their own dialog. */
export type ScreenCli = 'codex' | 'grok';
const DIALOG_WHOLE: Record<ScreenCli, (pty: IPty | undefined) => string | undefined> = { codex: codexDialogWhole, grok: grokDialogWhole };
const DIALOG_ON_SCREEN: Record<ScreenCli, (pty: IPty | undefined) => string | undefined> = { codex: codexDialogOnScreen, grok: grokDialogOnScreen };
const DIALOG_CUT: Record<ScreenCli, (pty: IPty | undefined) => string | undefined> = { codex: codexDialogCut, grok: grokDialogCut };
const SCREEN_CLIS: Record<string, ScreenCli> = { codex: 'codex', grok: 'grok' };

/** The choice of the dialog that does exactly `decision`, by its number, or undefined when it offers none. */
export function optionFor(block: string, decision: 'allow' | 'deny'): { key: string; text: string } | undefined {
  for (const raw of block.split('\n')) {
    const row = raw.trim();
    const m = OPTION.exec(row);
    if (m) {
      // A tool form's choice holds its name, then its description after a run of spaces.
      const words = m[2].trim();
      const text = words.split(/\s{2,}/)[0];
      if (decision === 'allow' && ALLOW.test(words) && !MORE_THAN_ONCE.test(words)) return { key: m[1], text };
      if (decision === 'deny' && DENY.test(words)) return { key: m[1], text };
      continue;
    }
    const g = GROK_OPTION.exec(row);
    if (!g) continue;
    // grok's "this once" allow is the numbered choice that says only "Yes": "Yes, allow edits in ... for this
    // session" and the unnumbered always-approve mode allow more than this once. Its refusal is "No, reject".
    const words = g[2].trim();
    if (decision === 'allow' && words === 'Yes') return { key: g[1], text: words };
    if (decision === 'deny' && /^No, reject\b/.test(words)) return { key: g[1], text: words };
  }
  return undefined;
}

/** The dialog without its mark: which choice is marked aside, the same dialog (codex's `›`, grok's `›` and `(●)`). */
const unmarked = (block: string) => block.split('\n').map((row) => row
  .replace(/^(\s*)[›>](\s?)/, '$1 $2')
  .replace(/^(\s*[┃│|]\s*)[›>](\s?)/, '$1 $2')
  .replace(/\(●\)/g, '(○)')).join('\n');
/** How many waits codex gets to take the key and redraw: 2 to 4 s measured on 0.178 (17/12), 10 s at 500 ms each. */
const TAKEN_WAITS = 20;

/**
 * The terminal's input held while an answer is typed (core/pty-manager.ts holdForAnswer). `release(typed)`: once Tars
 * typed a key, the keys held are dropped (the Audit's N1 on #926) and their count returned, for the person to be told.
 */
export type InputHold = { release: (typed: boolean) => number; quietFor: () => number };
/** How long no key from the window must have come before the dialog is read and answered. */
const QUIET_MS = 1000;

/** Types `decision` into the CLI's dialog `held` (codex's or grok's), as said above. Never throws. */
export async function typeAnswer(
  pty: IPty | undefined, held: string, decision: 'allow' | 'deny', wait: () => Promise<void> = () => new Promise((r) => setTimeout(r, 500)),
  holdInput?: (pty: IPty) => InputHold | undefined, cli: ScreenCli = 'codex',
): Promise<TypedDelivery> {
  const choice = optionFor(held, decision);
  if (!choice) return { delivered: 'not-delivered', why: `${cli} offers no choice that ${decision === 'allow' ? 'allows this call once' : 'refuses this call and goes on'}: nothing was typed` };
  if (!pty) return { delivered: 'not-delivered', why: 'its terminal is gone: nothing was typed' };
  const hold = holdInput?.(pty);
  if (holdInput && !hold) return { delivered: 'not-delivered', why: 'another answer was being typed into its terminal: nothing was typed' };
  let typed = false;
  let result: TypedDelivery = { delivered: 'not-delivered', why: 'nothing was typed' };
  try {
    // A key the window sent just before is in the screen read: at most four waits, the keys sent meanwhile held.
    for (let i = 0; hold && hold.quietFor() < QUIET_MS && i < 4; i++) await wait();
    if (hold && hold.quietFor() < QUIET_MS) return { delivered: 'not-delivered', why: 'keys kept coming from the window: nothing was typed' };
    result = await typeInto(pty, held, choice, wait, () => { typed = true; }, cli);
  } finally {
    // Once a key went in, what the window held would go into what codex shows next: dropped, and counted.
    const dropped = hold?.release(typed) ?? 0;
    if (typed && dropped > 0) result = { ...result, dropped };
  }
  return result;
}

async function typeInto(
  pty: IPty, held: string, choice: { key: string; text: string }, wait: () => Promise<void>, typedOne: () => void,
  cli: ScreenCli,
): Promise<TypedDelivery> {
  const whole = DIALOG_WHOLE[cli];
  if (whole(pty) !== held) return { delivered: 'not-delivered', why: 'the dialog on its screen had changed: nothing was typed' };
  try {
    pty.write(choice.key);
    typedOne();
    for (let i = 0; i < TAKEN_WAITS; i++) {
      await wait();
      const now = whole(pty);
      if (now === undefined || unmarked(now) !== unmarked(held)) return { delivered: 'typed' };
    }
    return { delivered: 'not-delivered', why: `${cli} did not take ${choice.key} ("${choice.text}"): its dialog was still on its screen 10 s on` };
  } catch (err) {
    return { delivered: 'not-delivered', why: `its terminal could not be written to: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export type ScreenQuestion = {
  tool: string; toolUseId: string; fields: Record<string, string>; waitingOn: AgentWaitingOn;
  /** Not whole on the screen: refused, never allowed (codexDialogCut). */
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
  /** The terminal's input held while an answer is typed (core/pty-manager.ts holdForAnswer). */
  holdInput?: (pty: IPty) => InputHold | undefined;
  /** The person's keys dropped because Tars typed an answer meanwhile (N1): the person is told how many. */
  tellDropped?: (agentId: string, count: number) => void;
  /** How many permission prompts the CLI fired for this agent: grok uses it to tell identical successive cards apart. */
  promptEpoch?: (agentId: string) => number;
}

/** The dialog held for each agent, and the dialogs no key could refuse, per agent. */
const held = new Map<string, { block: string; epoch: number }>();
const stuck = new Map<string, Set<string>>();
/** The agents an answer is being typed into: their screen moves under the keys, and is no new question. */
const delivering = new Set<string>();

/** One look at every codex or grok agent's screen. */
export function screenQuestionsPass(deps: ScreenQuestionsDeps): void {
  for (const agent of deps.agents()) {
    const cli = agent.provider ? SCREEN_CLIS[agent.provider] : undefined;
    if (!cli || delivering.has(agent.id)) continue;
    const pty = deps.ptyOf(agent.id);
    const block = pty ? DIALOG_WHOLE[cli](pty) : undefined;
    const epoch = cli === 'grok' ? deps.promptEpoch?.(agent.id) ?? 0 : 0;
    if (!block) {
      if (held.has(agent.id)) {
        held.delete(agent.id);
        stuck.delete(agent.id);
        deps.drop(agent.id);
      }
      continue;
    }
    // A codex waiting on a permission (codex-sessions.ts posts it, its turn open), or one whose dialog Tars already
    // follows: a dialog that replaced the one held, which codex-sessions does not post again.
    if (!held.has(agent.id) && (agent.status !== 'waiting' || agent.waitingReason !== 'permission')) continue;
    const current = held.get(agent.id);
    if ((current && current.block === block && current.epoch === epoch) || stuck.get(agent.id)?.has(block)) continue;
    held.set(agent.id, { block, epoch });
    const title = DIALOG_ON_SCREEN[cli](pty) ?? `${cli} asks`;
    console.log(`[screen-questions] ${agent.id}: ${cli}'s dialog held for its orchestrator or the person: ${oneLine(title)}`);
    const cut = DIALOG_CUT[cli](pty);
    deps.hold(agent, {
      tool: cli,
      toolUseId: `screen-${createHash('sha256').update(cli === 'grok' ? `${block}\n${epoch}` : block).digest('hex').slice(0, 16)}`,
      fields: { dialog: block },
      waitingOn: { kind: 'permission', text: oneLine(title) },
      ...(cut ? { withheld: true as const, withheldWhy: `dialog: ${cut}`, notAllowedBecause: `nobody saw this ${cli} dialog whole (${cut})` } : {}),
    }, {
      cli, answerVia: 'typed', screen: block,
      // grok's card does not leave the question to the person at the delay: Tars types its refusal (BAC-914).
      ...(cli === 'grok' ? { refuseAtDelay: true } : {}),
      deliver: async (decision) => {
        delivering.add(agent.id);
        let typed: TypedDelivery;
        try {
          typed = await typeAnswer(deps.ptyOf(agent.id), block, decision, undefined, deps.holdInput, cli);
        } finally {
          delivering.delete(agent.id);
        }
        if (typed.dropped) deps.tellDropped?.(agent.id, typed.dropped);
        if (typed.delivered === 'not-delivered' && !optionFor(block, decision)) {
          const set = stuck.get(agent.id) ?? new Set<string>();
          set.add(block);
          stuck.set(agent.id, set);
        }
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
  held.clear();
  stuck.clear();
  delivering.clear();
}
