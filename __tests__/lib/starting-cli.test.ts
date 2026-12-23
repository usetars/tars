import { describe, it, expect } from 'vitest';
import { onStartingCli, startingProvider } from '../../src/lib/starting-cli';
import { CLIS } from '../../src/lib/clis';

/**
 * The CLI a new agent, a built-in team and a built-in template open on: one the user has, never one Tars prefers
 * (BAC-1174, the owner's rule of 2026-12-23: no CLI is the main one).
 *
 * Every way it can fail, written before the code:
 * 1. With Codex alone installed, it says Claude: the form opens on a program that cannot run.
 * 2. The user's last agent is on another CLI than the first installed one, and it is not followed.
 * 3. The last agent's CLI is not installed any more, or takes no new agent, and it is proposed all the same.
 * 4. A chat's runner, which nobody chose a CLI for, counts as the user's last agent; or an agent with no date does
 *    before one that has one.
 * 5. Nothing is installed, and it names one: the caller must know there is none.
 * 6. A CLI still to come, or one that takes no new agent, is proposed because its program is found.
 * 7. A built-in put on another CLI keeps the model of the one it was written for ("sonnet" handed to Codex).
 * 8. A built-in the user changed, or a template or team of theirs, is moved off the CLI they chose.
 * 9. A built-in already on that CLI loses its model.
 */

const agent = (provider: string | undefined, createdAt?: string, kind?: string) => ({ provider, createdAt, kind }) as never;

describe('startingProvider', () => {
  it('1. is the CLI installed, whichever it is', () => {
    for (const cli of CLIS.filter(c => c.provider && !c.retired && !c.soon)) {
      expect(startingProvider({ [cli.provider!]: true }, []), cli.name).toBe(cli.provider);
    }
  });

  it('2. follows the last agent made, wherever it stands in the fleet', () => {
    const available = { claude: true, codex: true, pi: true };
    expect(startingProvider(available, [agent('pi', '2026-12-23T10:00:00.000Z'), agent('claude', '2026-12-01T10:00:00.000Z')])).toBe('pi');
    expect(startingProvider(available, [agent('claude', '2026-12-01T10:00:00.000Z'), agent('pi', '2026-12-23T10:00:00.000Z')])).toBe('pi');
  });

  it('3. passes over a last agent whose CLI cannot take a new one, to the one before it', () => {
    const fleet = [agent('codex', '2026-12-01T10:00:00.000Z'), agent('grok', '2026-12-22T10:00:00.000Z'), agent('gemini', '2026-12-23T10:00:00.000Z')];
    expect(startingProvider({ claude: true, codex: true, gemini: true, grok: false }, fleet)).toBe('codex');
  });

  it("4. leaves out a chat's runner, and puts an agent with no date last", () => {
    const available = { claude: true, codex: true, pi: true };
    expect(startingProvider(available, [agent('codex', '2026-12-01T10:00:00.000Z'), agent('pi', '2026-12-23T10:00:00.000Z', 'chat')])).toBe('codex');
    expect(startingProvider(available, [agent('pi'), agent('codex', '2026-12-01T10:00:00.000Z')])).toBe('codex');
  });

  it('5. says there is none when nothing is installed', () => {
    expect(startingProvider({}, [])).toBeNull();
    expect(startingProvider({ claude: false, codex: false }, [agent('claude', '2026-12-01T10:00:00.000Z')])).toBeNull();
  });

  it('6. never proposes a CLI that takes no new agent', () => {
    expect(startingProvider({ gemini: true }, [])).toBeNull();
    expect(startingProvider({ gemini: true, amp: true }, [])).toBe('amp');
  });
});

describe('onStartingCli', () => {
  const builtin = { builtin: true, provider: 'claude' as const, model: 'sonnet', displayName: 'Reviewer' };

  it('7. puts a built-in on it, without the model of the other one', () => {
    expect(onStartingCli(builtin, 'codex')).toEqual({ builtin: true, provider: 'codex', model: undefined, displayName: 'Reviewer' });
  });

  it("8. leaves what the user chose: a built-in they changed, and their own", () => {
    const changed = { ...builtin, overridden: true };
    const theirs = { ...builtin, builtin: false };
    expect(onStartingCli(changed, 'codex')).toBe(changed);
    expect(onStartingCli(theirs, 'codex')).toBe(theirs);
  });

  it('9. changes nothing when it is on it already, or when there is none', () => {
    expect(onStartingCli(builtin, 'claude')).toBe(builtin);
    expect(onStartingCli(builtin, null)).toBe(builtin);
  });
});
