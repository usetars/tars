// What the assistant's Agents step says of each program (3.0.0; frames 1.28 to 1.66 of design/b/first-launch.pen), and the
// owner's two rules of 23/12: every CLI is treated alike, and Hermes is one of them. Written before the code. How it fails:
// 1. A program Tars or the frames know is missing, or is there twice, or the count is not out of 27.
// 2. One program has words, a shape or a button of its own for the same facts: Claude Code, or Hermes ("not connected").
// 3. A program is said ready while it is not installed, is signed out, or while Tars cannot tell.
// 4. Continue waits for one program in particular, or opens with none that Tars can start.
// 5. The step says nothing of why it cannot be passed, or says it while it can; the page says more than that it is looking
//    (the rest is the greyed button's own).
// 6. A program Tars cannot start yet has a button, or lets the step be passed.
// 7. A key, or a server of models, counts with no program installed that can use it.
// 8. The detail says "signed in" of a program Tars cannot ask, or marks a step done before the one above it.
// 9. The first run asks for one program in particular, or offers its button while the programs are still looked for.
// 10. What main says of a program's sign-in becomes another state on the page: "not known" read as signed out, or a program
//    main has not answered about yet said anything but looked for.
// 11. A program linked on another machine that does not answer is said installed, not installed or signed out, opens the
//    step, or has words of its own; one Tars does not start is found by another way than main's word, Hermes first.
import { describe, expect, it } from 'vitest';
import { CLIS } from '../../src/lib/clis';
import { KEY_PROVIDERS } from '../../src/lib/key-providers';
import {
  agentStep, blockedLine, canContinue, keysFacts, lookingLine, ollamaFacts, PROGRAMS, programAction, programFacts, programSteps, programState, readyCount, readyNames, signInFacts, stateTone, stateWord, TOTAL,
  type ProgramFacts, type ProgramId, type ProgramState,
} from '../../src/lib/setup-programs';
import type { ProgramSignIn } from '../../src/types/electron';

const SOON = ['cursor', 'copilot', 'devin', 'vibe'];
const found = (o: Partial<ProgramFacts> = {}): ProgramFacts => ({ found: true, version: '1.2.3', connected: null, ...o });
const absent: ProgramFacts = { found: false, version: null, connected: null };
/** Every program absent, but the ones given. */
const all = (some: Partial<Record<ProgramId, ProgramState>> = {}, keysSet = 0) =>
  ({ states: Object.fromEntries(PROGRAMS.map(p => [p.id, some[p.id] ?? programState(absent)])) as Record<ProgramId, ProgramState>, keysSet });
const ready = programState(found({ connected: true }));

describe('the list', () => {
  it('holds every program once, in one order, 27 with the providers (1)', () => {
    expect(PROGRAMS.map(p => p.word)).toEqual([
      'claude', 'codex', 'Antigravity', 'qwen-code', 'opencode', 'kilo', 'pi', 'grok', 'amp', 'Cursor', 'GitHub Copilot', 'Devin', 'Mistral Vibe', 'Hermes', 'Ollama', 'API keys',
    ]);
    expect(TOTAL).toBe(27);
    expect(PROGRAMS.find(p => p.id === 'keys')?.also).toBe(`${KEY_PROVIDERS.length + 1} providers · on claude`);
    // Every program Tars starts is there: one added to clis.ts and not here is missing from the first launch.
    for (const cli of CLIS.filter(c => !c.soon && !c.retired)) expect(PROGRAMS.map(p => p.id), cli.id).toContain(cli.id);
  });
});

describe('one state, the same for every program', () => {
  it('says the same words for the same facts (2, 3)', () => {
    const words = (f: ProgramFacts) => stateWord(programState(f));
    expect(words({ found: null, version: null, connected: null })).toBe('checking');
    expect(words(absent)).toBe('not installed');
    expect(words({ ...absent, connected: true })).toBe('not installed');
    expect(words(found({ asking: true }))).toBe('checking');
    expect(words(found({ connected: false }))).toBe('not signed in');
    expect(words(found())).toBe('installed · 1.2.3');
    expect(words(found({ connected: true, who: 'Max' }))).toBe('ready · 1.2.3 · Max');
    expect(words(found({ connected: true, version: null }))).toBe('ready');
    expect(words(found({ error: 'did not answer' }))).toBe('did not answer');
  });
  it('is what main says of its sign-in, whichever program it is (2, 3, 10)', () => {
    for (const id of ['claude', 'codex', 'pi'] as const) {
      const word = (p?: Partial<ProgramSignIn>) => stateWord(programState(found(signInFacts(p && { id, state: 'unknown', version: '1.2.3', ...p }))));
      expect(word()).toBe('checking');
      expect(word({ state: 'ready', by: 'account', plan: 'Max' })).toBe('ready · 1.2.3 · Max');
      expect(word({ state: 'ready', by: 'account' })).toBe('ready · 1.2.3');
      expect(word({ state: 'ready', by: 'key' })).toBe('ready · 1.2.3 · key set');
      expect(word({ state: 'not-signed-in' })).toBe('not signed in');
      expect(word({ state: 'unknown' })).toBe('installed · 1.2.3');
      expect(word({ state: 'not-installed' })).toBe('installed · 1.2.3');
    }
  });
  it('has its tone from its kind alone (2)', () => {
    expect((['ready', 'installed', 'checking', 'to-install', 'to-connect', 'progress', 'refused'] as const).map(kind => stateTone({ kind })))
      .toEqual(['running', 'idle', 'idle', 'idle', 'waiting', 'info', 'error']);
  });
  it('is what main says, and nothing else, for one Tars does not start: Hermes as any other (2, 11)', () => {
    for (const id of [...SOON, 'hermes'] as ProgramSignIn['id'][]) {
      const word = (p?: Partial<ProgramSignIn>) => stateWord(programState(programFacts(p && { id, state: 'unknown', version: null, ...p })));
      expect(word(), id).toBe('checking');
      expect(word({ state: 'not-installed' }), id).toBe('not installed');
      expect(word({ version: '0.23.4' }), id).toBe('installed · 0.23.4');
      expect(word({ state: 'not-signed-in', version: '0.23.4' }), id).toBe('not signed in');
      expect(word({ state: 'ready', by: 'account', version: '0.23.4' }), id).toBe('ready · 0.23.4');
      // One that asks for no sign-in.
      expect(word({ state: 'ready', version: '0.23.4' }), id).toBe('ready · 0.23.4');
      expect(word({ noAnswer: true }), id).toBe('no answer');
    }
  });
  it('says of any program on another machine that it does not answer (11)', () => {
    for (const id of ['claude', 'codex', 'hermes'] as const) {
      const facts = programFacts({ id, state: 'unknown', version: null, noAnswer: true });
      const state = programState(facts);
      expect([stateWord(state), stateTone(state), programAction(id, state)], id).toEqual(['no answer', 'error', 'Details']);
      expect(canContinue(all({ [id]: state }).states), id).toBe(false);
      expect(readyCount(all({ [id]: state }).states, 0), id).toBe('0 of 27 ready');
      // Its page does not say it is installed: Tars could not see it.
      expect(programSteps(id, facts).map(s => [s.mark, s.text, s.aside]), id).toEqual([['done', '', undefined], ['refused', 'no answer', undefined]]);
      // The version it gave before it stopped answering is kept in its page, not in its row.
      expect(programSteps(id, { ...facts, version: '0.23.4' })[0].text, id).toBe('0.23.4');
    }
  });
  it('needs a program that can use the key, the models or the server (7)', () => {
    const keys = (f: Parameters<typeof keysFacts>[0]) => stateWord(programState(keysFacts(f)));
    expect(keys({ named: [], server: false, claude: true })).toBe('no key');
    expect(keys({ named: [], server: false, claude: null })).toBe('no key');
    expect(keys({ named: ['OpenRouter'], server: false, claude: true })).toBe('ready · OpenRouter');
    expect(keys({ named: ['OpenRouter'], server: false, claude: false })).toBe('claude is not installed');
    expect(keys({ named: ['OpenRouter'], server: false, claude: null })).toBe('checking');
    // A server of one's own runs under other programs than claude.
    expect(keys({ named: [], server: true, claude: false })).toBe('ready · Custom');
    const ollama = (f: Parameters<typeof ollamaFacts>[0]) => stateWord(programState(ollamaFacts(f)));
    expect(ollama({ installed: false, version: null, running: false, claude: true })).toBe('not installed');
    expect(ollama({ installed: true, version: '0.13.1', running: false, claude: true })).toBe('not running');
    expect(ollama({ installed: true, version: '0.13.1', running: true, claude: true })).toBe('ready · 0.13.1');
    expect(ollama({ installed: false, version: null, running: true, claude: true })).toBe('ready');
    expect(ollama({ installed: true, version: '0.13.1', running: true, claude: false })).toBe('claude is not installed');
    expect(ollama({ installed: null, version: null, running: null, claude: null })).toBe('checking');
  });
});

describe('the way on', () => {
  it('opens on any one program Tars can start, whichever it is (4)', () => {
    for (const p of PROGRAMS) expect(canContinue(all({ [p.id]: ready }).states), p.id).toBe(![...SOON, 'hermes'].includes(p.id));
    // Installed, and Tars cannot tell whether it is signed in: nothing says it cannot work.
    expect(canContinue(all({ opencode: programState(found()) }).states)).toBe(true);
    expect(canContinue(all({ codex: programState(found({ connected: false })) }).states)).toBe(false);
    expect(canContinue(all().states)).toBe(false);
  });
  it('says why it is closed, and nothing once it is open (5)', () => {
    expect(blockedLine(all().states)).toBe('One ready agent is enough to continue');
    expect(blockedLine(all({ claude: { kind: 'checking' } }).states)).toBe('Looking for your agents');
    expect(blockedLine(all({ claude: { kind: 'checking' }, codex: ready }).states)).toBe(null);
    // On the page itself: only that they are looked for.
    expect(lookingLine(all().states)).toBe(null);
    expect(lookingLine(all({ claude: { kind: 'checking' } }).states)).toBe('Looking for your agents');
    expect(lookingLine(all({ claude: { kind: 'checking' }, codex: ready }).states)).toBe(null);
    // One Tars cannot start would not open the step: it is not waited for.
    expect(lookingLine(all({ hermes: { kind: 'checking' } }).states)).toBe(null);
  });
  it('counts the ready ones, a key for one, and names them (1, 3)', () => {
    const some = all({ claude: ready, codex: programState(found()), hermes: ready, keys: ready }, 2);
    expect(readyCount(some.states, some.keysSet)).toBe('4 of 27 ready');
    expect(readyCount(all().states, 0)).toBe('0 of 27 ready');
    expect(readyNames(some.states)).toBe('claude, codex, Hermes, API keys');
    expect(readyNames(all().states)).toBe('');
  });
  it('is the same for the first run: any one, and nothing to click while they are looked for (9)', () => {
    expect(agentStep(all().states)).toEqual({ done: false, word: 'none ready', tone: 'waiting', open: true });
    expect(agentStep(all({ claude: { kind: 'checking' } }).states)).toEqual({ done: false, word: 'checking', tone: 'idle', open: false });
    expect(agentStep(all({ claude: programState(found({ connected: false })), kilo: ready }).states)).toEqual({ done: true, word: 'kilo', tone: 'running', open: false });
  });
  it('gives each the same button for the same state, and none to one it cannot start (2, 6)', () => {
    for (const { id } of PROGRAMS) {
      const button = (s: ProgramState) => programAction(id, s);
      if (SOON.includes(id)) { for (const s of [ready, programState(found()), programState(absent)]) expect(button(s), id).toBe(null); continue; }
      if (id === 'keys') { expect(button({ kind: 'to-connect' })).toBe('Add a key'); expect(button(ready)).toBe('Add a key'); continue; }
      expect(button(ready), id).toBe('Details');
      expect(button(programState(found())), id).toBe('Details');
      expect(button({ kind: 'to-connect' }), id).toBe(id === 'ollama' ? 'Details' : 'Sign in');
      expect(button({ kind: 'to-install' }), id).toBe(null);
      expect(button({ kind: 'checking' }), id).toBe(null);
    }
  });
});

describe('the detail', () => {
  it('is the same two steps for every command, by what is known alone (2, 8)', () => {
    const steps = (id: ProgramId, f: ProgramFacts) => programSteps(id, f).map(s => [s.title, s.mark, s.text]);
    for (const { id } of PROGRAMS.filter(p => ![...SOON, 'ollama', 'keys'].includes(p.id))) {
      const [, second] = programSteps(id, found());
      expect(steps(id, absent), id).toEqual([['Install', 'now', 'not installed'], [second.title, 'later', '']]);
      expect(steps(id, found()), id).toEqual([['Install', 'done', '1.2.3'], [second.title, 'now', '']]);
      expect(second.aside, id).toBe('sign-in unknown');
      expect(programSteps(id, found({ connected: false }))[1].aside, id).toBeUndefined();
      expect(steps(id, found({ connected: false })), id).toEqual([['Install', 'done', '1.2.3'], [second.title, 'now', 'not signed in']]);
      expect(steps(id, found({ connected: true, who: 'Max' })), id).toEqual([['Install', 'done', '1.2.3'], [second.title, 'done', 'Max']]);
      expect(steps(id, found({ error: 'did not answer' })), id).toEqual([['Install', 'done', '1.2.3'], [second.title, 'refused', 'did not answer']]);
    }
  });
  it('asks for claude first where the models run on it (7)', () => {
    const steps = (f: Parameters<typeof ollamaFacts>[0]) => programSteps('ollama', ollamaFacts(f)).map(s => [s.title, s.mark, s.text]);
    expect(steps({ installed: true, version: '0.13.1', running: true, claude: false })).toEqual([['claude', 'now', 'claude is not installed'], ['Ollama', 'later', '']]);
    expect(steps({ installed: true, version: '0.13.1', running: false, claude: true })).toEqual([['claude', 'done', ''], ['Ollama', 'now', 'not running']]);
    expect(steps({ installed: true, version: '0.13.1', running: true, claude: true })).toEqual([['claude', 'done', ''], ['Ollama', 'done', '0.13.1']]);
  });
});

// (BAC-1174, before its code) 11. A server of one's own is there and no program here can use it: the row says "no key", as
// if there were no server, or asks for claude, where other programs do.
describe("a server of one's own with no program to use it", () => {
  it('names the programs it needs (11)', () => {
    const keys = (f: Parameters<typeof keysFacts>[0]) => stateWord(programState(keysFacts(f)));
    const needs = 'needs Qwen Code, OpenCode or Kilo';
    expect(keys({ named: [], server: false, claude: false, needs })).toBe(needs);
    expect(keys({ named: ['OpenRouter'], server: false, claude: false, needs })).toBe(needs);
    expect(keys({ named: ['OpenRouter'], server: false, claude: true, needs })).toBe('ready · OpenRouter');
    expect(keys({ named: [], server: true, claude: false, needs })).toBe('ready · Custom');
    expect(keys({ named: [], server: false, claude: null, needs })).toBe('checking');
    expect(canContinue(all({ keys: programState(keysFacts({ named: [], server: false, claude: false, needs })) }).states)).toBe(false);
  });
});

// (BAC-1174, before its code) 10. Ollama answers with no model pulled, and is said ready: the first agent is made on it
// and has nothing to run.
describe('Ollama with no model', () => {
  it('is not ready until it has one (10)', () => {
    const facts = { installed: true, version: '0.14.0', running: true, claude: true };
    expect(stateWord(programState(ollamaFacts({ ...facts, models: 0 })))).toBe('no model');
    expect(programState(ollamaFacts({ ...facts, models: 1 })).kind).toBe('ready');
    // Not told how many: as before.
    expect(programState(ollamaFacts(facts)).kind).toBe('ready');
    expect(canContinue(all({ ollama: programState(ollamaFacts({ ...facts, models: 0 })) }).states)).toBe(false);
  });
});
