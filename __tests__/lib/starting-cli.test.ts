import { describe, it, expect } from 'vitest';
import { modeOnServer, nothingToRun, onStartingRun, onStartingTeam, startingOn, type StartingRun } from '../../src/lib/starting-cli';
import { PROGRAMS, type ProgramId, type ProgramKind, type ProgramState } from '../../src/lib/setup-programs';
import type { TeamTemplate } from '../../src/types/electron';

/**
 * What a new agent, a built-in team and a built-in template open on: a program the user has and that can run, never one
 * Tars prefers (BAC-1174, the owner's rule of 2026-12-23: no CLI is the main one). Whether a program can run is what the
 * setup assistant says of it (lib/setup-programs.ts), and nothing else.
 *
 * Every way it can fail, written before the code:
 * 1. With Codex alone, it says Claude: the first project's orchestrator is made on a program that is not there.
 * 2. With a server of models alone, the program it runs on being signed out, it says that program's own account; or it
 *    names the server without one of the models it serves.
 * 3. A program signed out, refused, not installed, or that Tars cannot start is proposed.
 * 4. One only installed, whose sign-in Tars cannot read, goes before one that is ready.
 * 5. The user's last agent is on another program than the first of the list, and is not followed.
 * 6. That agent's program cannot run any more, or this Tars does not know it, and it is proposed all the same.
 * 7. A chat's runner, which nobody chose a CLI for, counts as the user's last agent; or an agent with no date goes
 *    before one that has one.
 * 8. It answers before the programs are known: a team is made on Claude because Codex was still looked for. Or it waits
 *    for programs that cannot change the answer, or for ever when one of them never answers.
 * 9. Nothing can run, and it names one.
 * 10. A built-in put on another program keeps the model of the one it was written for ("sonnet" handed to Codex).
 * 11. A built-in the user changed, or a template or a team of theirs, is moved off the program they chose.
 * 12. A built-in already on that program loses its model.
 * 13. Claude Code on a server of models keeps the auto mode, which freezes there (BAC-964); or is given more rights than
 *     the built-in had.
 * 14. On a server of models, Claude Code goes first because it is Claude Code; or the program of the user's last agent,
 *     which can use that server, is passed over for another; or one only installed goes before one that is ready.
 * 15. Nothing here can run an agent, and nothing says so: the dialog opens on Claude Code, whose start is refused. Or it
 *     does not say which program the user's server needs, or names one that failed there.
 * 16. A program is there, signed out, and it says that none is installed; or it says nothing, for one program (Claude
 *     Code) that is treated apart from the others.
 * 17. A program is there whose sign-in Tars cannot read (Qwen Code, OpenCode, Kilo, Grok, Amp), and it says that something
 *     is missing; or it says so before every program is known.
 * 18. What Tars starts no agent on (Hermes, Cursor), or what is no program (Ollama with no model, a key not set), is
 *     counted as one that is there and signed out.
 */

const states = (some: Partial<Record<ProgramId, ProgramKind>>) =>
  Object.fromEntries(PROGRAMS.map(p => [p.id, { kind: some[p.id] ?? 'to-install' }])) as Record<ProgramId, ProgramState>;
const agent = (provider: string | undefined, createdAt?: string, more: { kind?: 'chat'; endpointId?: string } = {}) => ({ provider, createdAt, ...more }) as never;
const run = (r: StartingRun | null) => ({ pending: false, run: r });
const PENDING = { pending: true, run: null };
const OLLAMA: StartingRun = { provider: 'ollama', model: 'qwen3-coder:30b' };
const SERVER: StartingRun = { provider: 'pi', endpointId: 'e1', model: 'my-model' };

describe('startingOn', () => {
  it('1. is the only program there is, whichever it is', () => {
    for (const p of PROGRAMS.filter(x => x.starts && x.id !== 'ollama' && x.id !== 'keys')) {
      expect(startingOn(states({ [p.id]: 'installed' }), {}, []), p.id).toEqual(run({ provider: p.id as never }));
    }
  });

  it('2. is the server of models, with a model it serves, when nothing else is ready', () => {
    expect(startingOn(states({ claude: 'to-connect', ollama: 'ready' }), { ollama: [OLLAMA] }, [])).toEqual(run(OLLAMA));
    expect(startingOn(states({ claude: 'to-connect', keys: 'ready' }), { keys: [SERVER] }, [])).toEqual(run(SERVER));
    // Ready as far as the assistant can tell, with no model to run: nothing to start on.
    expect(startingOn(states({ ollama: 'ready' }), { ollama: [] }, [])).toEqual(run(null));
  });

  it('3. never proposes one that cannot run', () => {
    for (const kind of ['to-connect', 'refused', 'to-install', 'progress'] as const) {
      expect(startingOn(states({ claude: kind, amp: 'installed' }), {}, []), kind).toEqual(run({ provider: 'amp' }));
    }
    expect(startingOn(states({ hermes: 'ready', cursor: 'installed' }), {}, [])).toEqual(run(null));
  });

  it('4. puts a ready one before one that is only installed', () => {
    expect(startingOn(states({ claude: 'installed', codex: 'ready' }), {}, [])).toEqual(run({ provider: 'codex' }));
  });

  it('5. follows the last agent made, wherever it stands in the fleet', () => {
    const all = states({ claude: 'ready', pi: 'installed', keys: 'ready' });
    const pi = agent('pi', '2026-12-23T10:00:00.000Z');
    const claude = agent('claude', '2026-12-01T10:00:00.000Z');
    expect(startingOn(all, {}, [pi, claude])).toEqual(run({ provider: 'pi' }));
    expect(startingOn(all, {}, [claude, pi])).toEqual(run({ provider: 'pi' }));
    // On a server of models: that server, not the program's own account.
    expect(startingOn(all, { keys: [SERVER] }, [claude, agent('pi', '2026-12-23T10:00:00.000Z', { endpointId: 'e1' })])).toEqual(run(SERVER));
  });

  it('6. passes over a last agent whose program cannot run, to the one before it', () => {
    const fleet = [
      agent('codex', '2026-12-01T10:00:00.000Z'), agent('grok', '2026-12-20T10:00:00.000Z'), agent('gemini', '2026-12-21T10:00:00.000Z'),
      agent('from-a-newer-tars', '2026-12-22T10:00:00.000Z'), agent('pi', '2026-12-23T10:00:00.000Z', { endpointId: 'gone' }),
    ];
    expect(startingOn(states({ claude: 'ready', codex: 'installed' }), {}, fleet)).toEqual(run({ provider: 'codex' }));
  });

  it("7. leaves out a chat's runner, and puts an agent with no date last", () => {
    const all = states({ claude: 'ready', codex: 'ready', pi: 'ready' });
    expect(startingOn(all, {}, [agent('codex', '2026-12-01T10:00:00.000Z'), agent('pi', '2026-12-23T10:00:00.000Z', { kind: 'chat' })])).toEqual(run({ provider: 'codex' }));
    expect(startingOn(all, {}, [agent('pi'), agent('codex', '2026-12-01T10:00:00.000Z')])).toEqual(run({ provider: 'codex' }));
  });

  it('8. waits for what can change the answer, and for no longer than it is told to', () => {
    const looking = states({ claude: 'checking', codex: 'installed' });
    expect(startingOn(looking, {}, null)).toEqual(PENDING);
    expect(startingOn(looking, {}, [])).toEqual(PENDING);
    // The last agent's own program is known: the others change nothing.
    expect(startingOn(looking, {}, [agent('codex', '2026-12-01T10:00:00.000Z')])).toEqual(run({ provider: 'codex' }));
    expect(startingOn(looking, {}, [agent('claude', '2026-12-01T10:00:00.000Z')])).toEqual(PENDING);
    // One Tars cannot start may be looked for as long as it takes.
    expect(startingOn(states({ hermes: 'checking', codex: 'installed' }), {}, [])).toEqual(run({ provider: 'codex' }));
    // The time is up.
    expect(startingOn(looking, {}, null, false)).toEqual(run({ provider: 'codex' }));
  });

  it('9. says there is none when nothing can run', () => {
    expect(startingOn(states({}), {}, [agent('claude', '2026-12-01T10:00:00.000Z')])).toEqual(run(null));
  });
});

describe('a server of models', () => {
  const on = (provider: string, endpointId = 'e1') => ({ provider: provider as never, endpointId, model: 'my-model' });
  const keys = [on('codex'), on('qwen-code'), on('claude')];

  it('14. runs on the program of the last agent, else on one that is ready, else on an installed one', () => {
    // Claude Code signed out of its account: it can still use the server, and is no better than another for it.
    const all = states({ claude: 'to-connect', codex: 'to-install', 'qwen-code': 'installed', keys: 'ready' });
    expect(startingOn(all, { keys: [on('claude'), on('qwen-code')] }, [])).toEqual(run(on('qwen-code')));
    expect(startingOn(all, { keys }, [agent('claude', '2026-12-01T10:00:00.000Z')])).toEqual(run(on('claude')));
    expect(startingOn(states({ claude: 'to-connect', keys: 'ready' }), { keys: [on('claude')] }, [])).toEqual(run(on('claude')));
    // The user's own order of servers stands.
    expect(startingOn(all, { keys: [on('qwen-code', 'e2'), on('claude', 'e2'), on('qwen-code', 'e1')] }, [])).toEqual(run(on('qwen-code', 'e2')));
    // A provider's key goes before a server, as it did.
    expect(startingOn(all, { keys: [{ provider: 'deepseek' }, ...keys] }, [])).toEqual(run({ provider: 'deepseek' }));
  });

  it('15. names the program it needs when none here can use it', () => {
    expect(nothingToRun(states({}), run(null), { name: 'Home vLLM', needs: ['Kilo', 'OpenCode', 'Qwen Code'] })).toBe('Home vLLM needs Kilo, OpenCode or Qwen Code');
    expect(nothingToRun(states({}), run(null), { name: 'Home vLLM', needs: ['Kilo'] })).toBe('Home vLLM needs Kilo');
  });
});

// Each of the nine programs alone on the computer, as the dialog asks it: what it starts on, then what is missing.
describe('what is missing, where nothing can run', () => {
  const PROGRAM_IDS = PROGRAMS.filter(p => p.starts && p.id !== 'ollama' && p.id !== 'keys').map(p => p.id);
  const said = (some: Partial<Record<ProgramId, ProgramKind>>, wait = true) => nothingToRun(states(some), startingOn(states(some), {}, [], wait), null);

  it('15. is a program, when there is none', () => {
    expect(said({})).toBe('No agent program is installed');
    expect(nothingToRun(states({}), PENDING, null)).toBe(null);
  });

  it('16. is a sign-in, when one or more are there and none is signed in, whichever they are', () => {
    for (const id of PROGRAM_IDS) expect(said({ [id]: 'to-connect' }), id).toBe('No agent program is signed in');
    expect(said({ claude: 'to-connect', codex: 'to-connect', pi: 'to-connect' })).toBe('No agent program is signed in');
  });

  it('17. is nothing, when one is there and Tars cannot tell whether it is signed in', () => {
    for (const id of ['qwen-code', 'opencode', 'kilo', 'grok', 'amp'] as const) {
      expect(startingOn(states({ [id]: 'installed', codex: 'to-connect' }), {}, []), id).toEqual(run({ provider: id }));
      expect(said({ [id]: 'installed' }), id).toBe(null);
      expect(said({ [id]: 'installed', codex: 'to-connect' }), id).toBe(null);
    }
    // The time is up, and one is still looked for or did not answer: nobody knows, so nothing is said to be missing.
    for (const kind of ['checking', 'refused', 'progress'] as const) {
      expect(said({ amp: kind }, false), kind).toBe(null);
      expect(said({ amp: kind, codex: 'to-connect' }, false), kind).toBe(null);
    }
  });

  it('18. counts only the programs Tars starts an agent on', () => {
    expect(said({ hermes: 'to-connect', cursor: 'installed', ollama: 'to-connect', keys: 'to-connect' })).toBe('No agent program is installed');
  });
});

describe('a built-in on what it starts on', () => {
  const builtin = { builtin: true, overridden: false, provider: 'claude' as const, model: 'sonnet', permissionMode: 'auto' as const, displayName: 'Reviewer' };

  it('10. runs on it, without the model of the other one', () => {
    expect(onStartingRun(builtin, { provider: 'codex' })).toEqual({ ...builtin, provider: 'codex', model: undefined });
    expect(onStartingRun(builtin, OLLAMA)).toEqual({ ...builtin, provider: 'ollama', model: 'qwen3-coder:30b' });
    expect(onStartingRun(builtin, SERVER)).toEqual({ ...builtin, provider: 'pi', model: 'my-model', endpointId: 'e1' });
  });

  it('11. is left alone once it is the choice of the user', () => {
    const team = { id: 't', builtin: true, members: [{ name: 'Lead', provider: 'claude' }, { name: 'Dev', provider: 'claude' }] } as unknown as TeamTemplate;
    expect(onStartingTeam(team, { provider: 'codex' }).members.map(m => m.provider)).toEqual(['codex', 'codex']);
    const theirs = { ...team, builtin: false };
    expect(onStartingTeam(theirs, { provider: 'codex' })).toBe(theirs);
  });

  it('12. is unchanged when it runs on it already, or when nothing can run', () => {
    expect(onStartingRun(builtin, { provider: 'claude' })).toBe(builtin);
    expect(onStartingRun(builtin, null)).toBe(builtin);
  });

  it('13. asks before it acts when it is Claude Code on a server of models, and keeps its mode anywhere else', () => {
    const onServer = { provider: 'claude' as const, endpointId: 'e1', model: 'my-model' };
    expect(onStartingRun(builtin, onServer)).toMatchObject({ endpointId: 'e1', permissionMode: 'normal' });
    expect(onStartingRun({ ...builtin, permissionMode: 'bypass' as const }, onServer).permissionMode).toBe('bypass');
    expect(onStartingRun(builtin, SERVER).permissionMode).toBe('auto');
    expect(modeOnServer('auto', 'claude', 'e1')).toBe('normal');
    expect(modeOnServer('auto', 'claude', null)).toBe('auto');
    expect(modeOnServer('plan', 'claude', 'e1')).toBe('plan');
  });
});
