import { describe, it, expect, vi, afterEach } from 'vitest';
import { ScreenQuestionWatch, startScreenQuestionWatch, type ScreenQuestionAgent } from '../../../electron/services/screen-question-watch';

/**
 * A CLI question seen on the agent's screen makes it read as waiting, and is cleared when the question goes (BAC-870).
 *
 * A confirmation, a choice or a sign-in prompt from a CLI that reports no hook for it (Claude Code's account question,
 * codex's sign-in, agy's pickers) used to leave the agent reading running or idle, with nothing saying a person has to
 * answer. The watch reads the screen and moves the agent itself, without posting a session id the route would refuse.
 *
 * The ways it fails, written before the code:
 * 1. A question on the screen is not shown as waiting, or is shown without its words, or is announced at every tick.
 * 2. The question answered, the agent stays waiting (or a later tick clears a running or permission state).
 * 3. A question posted by a hook (AskUserQuestion) is cleared because no screen question was seen by this watch.
 * 4. A detailed text already set on the agent (codex's sign-in, naming both homes) is overwritten by the generic one.
 * 5. A stopped or asleep agent whose screen still shows a question is moved to waiting.
 * 6. The question changes session, or the agent leaves the fleet: the old question is kept, or its wait never clears.
 * 7. A permission dialog is overwritten by a screen question.
 * 8. One agent whose screen cannot be read keeps the others from being read.
 * 9. A question after a failed turn leaves the error in place.
 */

function bench(first: Partial<ScreenQuestionAgent> = {}) {
  const agent: ScreenQuestionAgent = { id: 'a1', status: 'running', ...first };
  const fleet: ScreenQuestionAgent[] = [agent];
  const changes: Array<{ id: string; status: string; waitingOn?: string }> = [];
  let screen: string | undefined;
  const watch = new ScreenQuestionWatch({
    agents: () => fleet,
    questionOf: () => screen,
    changed: (changed) => changes.push({ id: changed.id, status: changed.status, waitingOn: changed.waitingOn?.text }),
    now: () => 1000,
  });
  return { agent, fleet, changes, watch, show: (question: string | undefined) => { screen = question; } };
}

const SIGN_IN = 'Sign in with ChatGPT to use Codex';

afterEach(() => { vi.useRealTimers(); });

describe('a CLI question on the screen', () => {
  it('1. shows the agent waiting on a question, with its words and when it opened, once', () => {
    const b = bench();
    b.show(SIGN_IN);
    b.watch.tick(); b.watch.tick(); b.watch.tick();

    expect(b.agent.status).toBe('waiting');
    expect(b.agent.waitingReason).toBe('question');
    expect(b.agent.waitingOn).toEqual({ kind: 'question', text: SIGN_IN });
    expect(b.agent.dialogSince).toBe(new Date(1000).toISOString());
    expect(b.changes).toEqual([{ id: 'a1', status: 'waiting', waitingOn: SIGN_IN }]);
  });

  it('2. clears the wait once the question goes, once, and leaves a running agent alone', () => {
    const b = bench();
    b.show(SIGN_IN);
    b.watch.tick();
    b.show(undefined);
    b.watch.tick(); b.watch.tick();

    expect(b.agent.status).toBe('idle');
    expect(b.agent.waitingReason).toBeUndefined();
    expect(b.agent.waitingOn).toBeUndefined();
    expect(b.agent.dialogSince).toBeUndefined();
    expect(b.changes.map(c => c.status)).toEqual(['waiting', 'idle']);

    b.agent.status = 'running';
    b.show(SIGN_IN);
    b.watch.tick();
    b.show(undefined);
    b.watch.tick();
    expect(b.agent.status).toBe('running');
  });

  it('3. never clears a question a hook posted', () => {
    const b = bench({ status: 'waiting', waitingReason: 'question', waitingOn: { kind: 'question', text: 'Which branch?' } });
    b.show(undefined);
    b.watch.tick(); b.watch.tick();

    expect(b.agent.status).toBe('waiting');
    expect(b.agent.waitingOn).toEqual({ kind: 'question', text: 'Which branch?' });
    expect(b.changes).toEqual([]);
  });

  it('4. keeps a detailed text already set, and clears it when the screen question goes', () => {
    const detailed = 'codex asks to sign in: Tars starts it on ~/.codex, and your login is in ~/elsewhere';
    const b = bench({ status: 'waiting', waitingReason: 'question', waitingOn: { kind: 'question', text: detailed }, dialogSince: new Date(500).toISOString() });
    b.show(SIGN_IN);
    b.watch.tick(); b.watch.tick();
    expect(b.agent.waitingOn?.text).toBe(detailed);
    expect(b.changes).toEqual([]);

    b.show(undefined);
    b.watch.tick();
    expect(b.agent.status).toBe('idle');
    expect(b.agent.waitingOn).toBeUndefined();
    expect(b.changes.map(c => c.status)).toEqual(['idle']);
  });

  it.each(['stopped', 'asleep'])('5. an agent that is %s with a question on its screen is not moved', (status) => {
    const b = bench({ status });
    b.show(SIGN_IN);
    b.watch.tick();
    expect(b.agent.status).toBe(status);
    expect(b.agent.waitingOn).toBeUndefined();
    expect(b.changes).toEqual([]);
  });

  it('6. clears the old session\'s wait and reads the new screen', () => {
    const b = bench({ currentSessionId: 's1' });
    b.show(SIGN_IN);
    b.watch.tick();
    b.agent.currentSessionId = 's2';
    b.show('Select login method:');
    b.watch.tick();
    expect(b.agent.status).toBe('waiting');
    expect(b.agent.waitingOn).toEqual({ kind: 'question', text: 'Select login method:' });
    expect(b.changes.map(c => c.waitingOn)).toEqual([SIGN_IN, 'Select login method:']);

    b.agent.currentSessionId = 's3';
    b.show(undefined);
    b.watch.tick();
    expect(b.agent.status).toBe('idle');
    expect(b.changes.at(-1)?.status).toBe('idle');
  });

  it('6. forgets an agent that left the fleet, and reads it afresh when it returns', () => {
    const b = bench();
    b.show(SIGN_IN);
    b.watch.tick();
    b.fleet.length = 0;
    b.watch.tick();
    const fresh: ScreenQuestionAgent = { id: 'a1', status: 'idle' };
    b.fleet.push(fresh);
    b.show(undefined);
    b.watch.tick();
    expect(fresh.status).toBe('idle');
    expect(fresh.waitingOn).toBeUndefined();
  });

  it('7. never overwrites a permission dialog', () => {
    const b = bench({ status: 'waiting', waitingReason: 'permission', waitingOn: { kind: 'permission', text: 'Bash ls' } });
    b.show(SIGN_IN);
    b.watch.tick();
    expect(b.agent.waitingReason).toBe('permission');
    expect(b.agent.waitingOn).toEqual({ kind: 'permission', text: 'Bash ls' });
    expect(b.changes).toEqual([]);
  });

  it('8. an agent whose screen cannot be read does not keep the others from being read', () => {
    const good: ScreenQuestionAgent = { id: 'good', status: 'running' };
    const bad: ScreenQuestionAgent = { id: 'bad', status: 'running' };
    const changes: string[] = [];
    const watch = new ScreenQuestionWatch({
      agents: () => [bad, good],
      questionOf: (id) => { if (id === 'bad') throw new Error('no mirror'); return SIGN_IN; },
      changed: (agent) => changes.push(agent.id),
      now: () => 1,
    });
    watch.tick();
    expect(good.status).toBe('waiting');
    expect(bad.status).toBe('running');
    expect(changes).toEqual(['good']);
  });

  it('9. a question after a failed turn clears the error', () => {
    const b = bench({ status: 'error', error: 'it failed' });
    b.show(SIGN_IN);
    b.watch.tick();
    expect(b.agent.status).toBe('waiting');
    expect(b.agent.error).toBeUndefined();
  });

  it('10. a different question replaces the words and opens a new wait', () => {
    let now = 1000;
    const agent: ScreenQuestionAgent = { id: 'a1', status: 'running' };
    let screen = SIGN_IN;
    const changes: string[] = [];
    const watch = new ScreenQuestionWatch({
      agents: () => [agent],
      questionOf: () => screen,
      changed: (changed) => changes.push(changed.waitingOn?.text ?? changed.status),
      now: () => now,
    });
    watch.tick();
    now = 5000;
    screen = 'Select login method:';
    watch.tick();
    expect(agent.waitingOn).toEqual({ kind: 'question', text: 'Select login method:' });
    expect(agent.dialogSince).toBe(new Date(5000).toISOString());
    expect(changes).toEqual([SIGN_IN, 'Select login method:']);
  });

  it('reads the screen every second until stopped', () => {
    vi.useFakeTimers();
    const agent: ScreenQuestionAgent = { id: 'a1', status: 'running' };
    let screen: string | undefined;
    const stop = startScreenQuestionWatch({ agents: () => [agent], questionOf: () => screen, changed: () => {}, now: () => 1 });
    screen = SIGN_IN;
    vi.advanceTimersByTime(1000);
    expect(agent.status).toBe('waiting');
    stop();
    agent.status = 'running';
    screen = undefined;
    vi.advanceTimersByTime(3000);
    expect(agent.status).toBe('running');
  });
});
