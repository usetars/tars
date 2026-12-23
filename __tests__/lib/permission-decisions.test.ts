import { describe, it, expect } from 'vitest';
import { addDecision, decisionLine, leadNote, OWNER_SWITCH_NAMES, screenLines } from '../../src/lib/permission-decisions';
import type { AgentStatus, PermissionDecisionEntry } from '../../src/types/electron';

/**
 * What the window reads of a worker's permission question its lead may answer, and of the register of decisions
 * (BAC-906, 2.1.0; the owner's decision of 17/12: a worker's lead answers any question, on every CLI, and the person's
 * answer always wins). Frames: `Permission asked of Tars · its lead answers` and `... · new interface, its lead
 * answers` in design/tars-redesign.pen. Written before the code. How it can fail:
 * 1. a name, a tool, a subject or a reason carries a character that hides, turns or breaks text (an agent chose it):
 *    a U+202E turned the row around, a line separator split it. Each is flattened, as stop-line does a name;
 * 2. a question with nothing to name: an empty subject printed "Bash · " with a dangling separator;
 * 3. the lead's name empty or only spaces: the row read "by " and the line " answers";
 * 4. the delay's minutes not a whole positive number (0, NaN, 2.5, negative): the row read "nobody answered in NaN min";
 * 5. an owner switch the window does not know: shown by its own name, never dropped or blank;
 * 6. not delivered with no why: the row ended on a separator, and read as delivered at a glance; it must say so, in
 *    the waiting ink (late), whatever the why;
 * 7. a time that does not parse printed "Invalid Date" or "NaN:NaN"; a decision of another day read as today's;
 * 8. the register's event carries every agent's decisions: a window open on one worker listed its teammates';
 * 9. the same decision twice (the event arrives after the load that already holds it): listed twice;
 * 10. an older decision arriving after a newer one (two windows, a slow event): listed on top; newest first always;
 * 11. the list grows without end while the window stays open: kept to the limit asked;
 * 12. a question kept by the person still read "<lead> answers", and one with no lead read a lead line at all;
 * 13. the person's own answer and the delay's: the chef's reason shown for them, or the delay's long reason,
 *     where only the lead's reason is the lead's to give;
 * 15. a refusal at the delay that its program never took (it closed, or stopped asking, first) says the question was left
 *     to the person, who has none to answer: Tars refused it. It reads as every refusal at the delay, and as not
 *     delivered, with why. A question the delay leaves at its dialog (codex) is no decision, and is not in the register;
 * 14. a typed question's dialog (codex, Antigravity: `permissionAsk.screen`) is shown as the screen showed it, whole,
 *     in a fixed-width font: a character that hides or turns text was drawn as nothing, so the person allowed what
 *     they did not see; a CR LF read as two breaks; blank lines at its end pushed the answers out of the block.
 */

const base: PermissionDecisionEntry = {
  id: 'pd-0000aaaa', at: '2026-12-17T10:03:00.000Z', agentId: 'w1', agentName: 'Frontend Engineer', cli: 'claude',
  tool: 'Bash', subject: 'npm run build && npm test', fingerprint: 'f1', decision: 'allow',
  by: { kind: 'chef', id: 'o1', name: 'Orchestrator' }, delivered: 'hook',
};
const at = (iso: string) => new Date(iso);
const now = at('2026-12-17T12:00:00');

describe('decisionLine', () => {
  it('reads allowed by the lead, what, and how it reached the CLI', () => {
    const l = decisionLine(base, now);
    expect(l.word).toBe('allowed');
    expect(l.what).toBe('Bash · npm run build && npm test');
    expect(l.who).toBe('by Orchestrator');
    expect(l.delivered).toBe('reached claude by its hook');
    expect(l.late).toBe(false);
  });

  it('says a typed answer was typed at the CLI\'s dialog, and a deny is denied', () => {
    const l = decisionLine({ ...base, cli: 'codex', decision: 'deny', delivered: 'typed' }, now);
    expect(l.word).toBe('denied');
    expect(l.delivered).toBe('typed at codex\'s dialog');
  });

  it('flattens what an agent chose (1)', () => {
    const l = decisionLine({ ...base, tool: 'Ba\u202Esh', subject: 'echo a\u2028rm -rf b', by: { kind: 'chef', id: 'o1', name: 'Orch\u2029estrator' } }, now);
    expect(l.what).not.toMatch(/[\u202E\u2028\u2029]/);
    expect(l.who).not.toMatch(/[\u2029]/);
  });

  it('names the tool alone when there is no subject (2)', () => {
    expect(decisionLine({ ...base, subject: '' }, now).what).toBe('Bash');
    expect(decisionLine({ ...base, subject: '  ' }, now).what).toBe('Bash');
  });

  it('says its orchestrator when the orchestrator has no name (3)', () => {
    expect(decisionLine({ ...base, by: { kind: 'chef', id: 'o1', name: '  ' } }, now).who).toBe('by its orchestrator');
  });

  it('shows the lead\'s reason, never the person\'s or the delay\'s (13)', () => {
    expect(decisionLine({ ...base, reason: 'not on this branch' }, now).who).toBe('by Orchestrator · not on this branch');
    expect(decisionLine({ ...base, by: { kind: 'person' }, reason: 'x' }, now).who).toBe('by you');
    expect(decisionLine({ ...base, decision: 'deny', by: { kind: 'delay', minutes: 30 }, reason: 'Nobody answered this in Tars' }, now).who)
      .toBe('nobody answered in 30 min');
  });

  it('says the delay without a number when it is not a whole positive one (4)', () => {
    for (const minutes of [0, Number.NaN, 2.5, -3]) {
      expect(decisionLine({ ...base, by: { kind: 'delay', minutes } }, now).who).toBe('nobody answered in time');
    }
  });

  it('names a known owner switch in words, an unknown one by its own name (5)', () => {
    expect(decisionLine({ ...base, by: { kind: 'owner-switch', name: 'chromeActsWithoutAsking' } }, now).who)
      .toBe(`by the switch ${OWNER_SWITCH_NAMES.chromeActsWithoutAsking}`);
    expect(decisionLine({ ...base, by: { kind: 'owner-switch', name: 'someNewSwitch' } }, now).who).toBe('by the switch someNewSwitch');
    expect(decisionLine({ ...base, by: { kind: 'owner-switch', name: '' } }, now).who).toBe('by an owner switch');
  });

  it('says a refusal at the delay the same way, whether its program took it or not, and never that it was left to the person (15)', () => {
    const refused = { ...base, decision: 'deny' as const, by: { kind: 'delay' as const, minutes: 10 } };
    const why = 'its program closed, or stopped asking, before it took the answer';
    const notTaken = decisionLine({ ...refused, delivered: 'not-delivered', deliveredWhy: why }, now);
    expect(notTaken).toMatchObject({ word: 'denied', who: 'nobody answered in 10 min', delivered: `not delivered · ${why}`, late: true });
    expect(decisionLine(refused, now)).toMatchObject({ word: 'denied', who: 'nobody answered in 10 min', delivered: 'reached claude by its hook', late: false });
    expect(decisionLine({ ...refused, by: { kind: 'delay', minutes: 0 }, delivered: 'not-delivered' }, now).who).toBe('nobody answered in time');
  });

  it('says not delivered, late, with or without its why (6)', () => {
    const a = decisionLine({ ...base, delivered: 'not-delivered', deliveredWhy: 'its dialog had gone' }, now);
    expect(a.delivered).toBe('not delivered · its dialog had gone');
    expect(a.late).toBe(true);
    const b = decisionLine({ ...base, delivered: 'not-delivered' }, now);
    expect(b.delivered).toBe('not delivered');
    expect(b.late).toBe(true);
  });

  it('reads the time today, the day before it, and nothing for one that does not parse (7)', () => {
    expect(decisionLine({ ...base, at: new Date('2026-12-17T10:03:00').toISOString() }, now).at).toBe('10:03');
    expect(decisionLine({ ...base, at: new Date('2026-12-16T23:58:00').toISOString() }, now).at).toBe('16 Dec 23:58');
    expect(decisionLine({ ...base, at: 'not a date' }, now).at).toBe('');
  });
});

describe('addDecision', () => {
  const e = (id: string, iso: string, agentId = 'w1'): PermissionDecisionEntry => ({ ...base, id, at: iso, agentId });

  it('keeps one agent\'s decisions only, when the list is one agent\'s (8)', () => {
    expect(addDecision([], e('pd-1', '2026-12-17T10:00:00Z', 'w2'), { agentId: 'w1', limit: 50 })).toEqual([]);
    expect(addDecision([], e('pd-1', '2026-12-17T10:00:00Z', 'w2'), { limit: 50 })).toHaveLength(1);
  });

  it('lists a decision once (9)', () => {
    const one = addDecision([], e('pd-1', '2026-12-17T10:00:00Z'), { limit: 50 });
    expect(addDecision(one, e('pd-1', '2026-12-17T10:00:00Z'), { limit: 50 })).toHaveLength(1);
  });

  it('keeps the newest first, whatever the order they arrive in (10)', () => {
    let l = addDecision([], e('pd-2', '2026-12-17T10:05:00Z'), { limit: 50 });
    l = addDecision(l, e('pd-1', '2026-12-17T10:00:00Z'), { limit: 50 });
    l = addDecision(l, e('pd-3', '2026-12-17T10:09:00Z'), { limit: 50 });
    expect(l.map(x => x.id)).toEqual(['pd-3', 'pd-2', 'pd-1']);
  });

  it('keeps no more than the limit (11)', () => {
    let l: PermissionDecisionEntry[] = [];
    for (let i = 0; i < 8; i++) l = addDecision(l, e(`pd-${i}`, `2026-12-17T10:0${i}:00Z`), { limit: 5 });
    expect(l.map(x => x.id)).toEqual(['pd-7', 'pd-6', 'pd-5', 'pd-4', 'pd-3']);
  });
});

describe('leadNote', () => {
  const ask = (more: Partial<NonNullable<AgentStatus['permissionAsk']>>): NonNullable<AgentStatus['permissionAsk']> => ({
    tool: 'Bash', askedAt: '2026-12-17T10:02:00Z', until: '2026-12-17T10:32:00Z', subject: 'npm test', fields: { command: 'npm test' }, ...more,
  });

  it('names the lead while it holds the question, says taken back once kept, and nothing without a lead (12)', () => {
    expect(leadNote(ask({ chef: { id: 'o1', name: 'Orchestrator' } }))).toEqual({ label: 'Orchestrator answers', kept: false, name: 'Orchestrator' });
    expect(leadNote(ask({ chef: { id: 'o1', name: 'Orchestrator' }, keptByPerson: true }))).toEqual({ label: 'taken back', kept: true, name: 'Orchestrator' });
    expect(leadNote(ask({}))).toBeNull();
    expect(leadNote(undefined)).toBeNull();
  });

  it('flattens the orchestrator\'s name, and says its orchestrator for an empty one (1, 3)', () => {
    expect(leadNote(ask({ chef: { id: 'o1', name: 'Or\u202Ech' } }))?.label).not.toMatch(/\u202E/);
    expect(leadNote(ask({ chef: { id: 'o1', name: '' } }))?.label).toBe('its orchestrator answers');
  });
});

describe('screenLines', () => {
  it('keeps the dialog whole, line by line, every space kept (14)', () => {
    expect(screenLines('  Allow command?\n  $ rm -rf build\n\n  1. Yes  2. No')).toEqual(['  Allow command?', '  $ rm -rf build', '', '  1. Yes  2. No']);
  });

  it('shows a character that hides or turns text as U+FFFD, never as nothing (14)', () => {
    expect(screenLines('rm -rf \u202Ebuild')).toEqual(['rm -rf \uFFFDbuild']);
    expect(screenLines('a\u200Bb')).toEqual(['a\uFFFDb']);
  });

  it('reads CR LF and CR as one break, and drops blank lines at the end (14)', () => {
    expect(screenLines('one\r\ntwo\rthree\n\n\n')).toEqual(['one', 'two', 'three']);
    expect(screenLines('')).toEqual([]);
    expect(screenLines(undefined)).toEqual([]);
  });
});
