import { describe, it, expect } from 'vitest';
import { AgyDialogWatch, type AgyAgent } from '../../../electron/services/agy-dialogs';

/**
 * An Antigravity agent at a permission question reads as waiting for an answer (2.1.0).
 *
 * agy fires no hook for its question: seen in the test app on 2026-12-16, two agents read `running` while agy waited for
 * good. The watch reads the screen and posts what Claude Code's PermissionRequest hook posts, then, once the question is
 * gone, what its PostToolUse does.
 *
 * The ways it fails, written before the code:
 * 1. A question is not told, or told at every tick.
 * 2. Answered, the agent stays waiting; or it is put back to running after its turn ended, or its terminal went.
 * 3. A question of an agent that runs nothing (its screen left as it was, the agent stopped) is told.
 * 4. A second question right after the first keeps the first one's words.
 * 5. An agent with no session yet is posted for, which the route refuses; its question must be told once it has one.
 * 6. Another CLI's agent is read.
 */

function bench(first: Partial<AgyAgent> = {}) {
  const agent: AgyAgent = { id: 'ag', provider: 'antigravity', status: 'running', currentSessionId: 's1', ...first };
  const fleet = [agent];
  const posts: Array<Record<string, unknown>> = [];
  let screen: string | undefined;
  const watch = new AgyDialogWatch({
    agents: () => fleet, dialogTitle: () => screen, now: () => 1000,
    // As the hooks route does: the status moves as posted.
    post: async (agentId, { body }) => { posts.push({ agentId, ...body }); agent.status = body.status as string; agent.waitingReason = body.waiting_reason as string | undefined; },
  });
  return { agent, fleet, posts, watch, show: (s: string | undefined) => { screen = s; } };
}
const FILE = 'Allow creation of this file? /work/a.txt';
const COMMAND = 'Run this command? date';

describe('an agy permission question', () => {
  it('1. is told once, with what it asks about', async () => {
    const b = bench();
    await b.watch.tick();
    expect(b.posts).toEqual([]);
    b.show(FILE);
    await b.watch.tick(); await b.watch.tick(); await b.watch.tick();
    expect(b.posts).toEqual([{ agentId: 'ag', agent_id: 'ag', session_id: 's1', status: 'waiting', waiting_reason: 'permission', tool_name: 'agy', tool_input: { command: FILE }, opened_at: 1000 }]);
  });

  it('2. answered, the agent runs again, once', async () => {
    const b = bench();
    b.show(FILE); await b.watch.tick();
    b.show(undefined); await b.watch.tick(); await b.watch.tick();
    expect(b.posts.slice(1)).toEqual([{ agentId: 'ag', agent_id: 'ag', session_id: 's1', status: 'running' }]);
  });

  it.each(['idle', 'stopped', 'error', 'asleep'])('2. is not put back to running when it is %s by then', async (status) => {
    const b = bench();
    b.show(FILE); await b.watch.tick();
    b.agent.status = status; b.agent.waitingReason = undefined;
    b.show(undefined); await b.watch.tick(); await b.watch.tick();
    expect(b.posts).toHaveLength(1);
  });

  it('2. nor a new session by the last one\'s question', async () => {
    const b = bench();
    b.show(FILE); await b.watch.tick();
    b.agent.currentSessionId = 's2'; b.agent.status = 'running'; b.agent.waitingReason = undefined;
    b.show(undefined); await b.watch.tick();
    expect(b.posts).toHaveLength(1);
  });

  it.each(['idle', 'stopped', 'asleep'])('3. a screen left by an agent that is %s is no question', async (status) => {
    const b = bench({ status });
    b.show(FILE); await b.watch.tick();
    expect(b.posts).toEqual([]);
  });

  it('4. a second question has its own words', async () => {
    const b = bench();
    b.show(FILE); await b.watch.tick();
    b.show(COMMAND); await b.watch.tick(); await b.watch.tick();
    expect(b.posts.map(p => [p.status, (p.tool_input as { command?: string } | undefined)?.command])).toEqual([['waiting', FILE], ['running', undefined], ['waiting', COMMAND]]);
  });

  it('5. waits for the session, then is told', async () => {
    const b = bench({ currentSessionId: undefined });
    b.show(FILE); await b.watch.tick();
    expect(b.posts).toEqual([]);
    b.agent.currentSessionId = 's1'; await b.watch.tick();
    expect(b.posts).toHaveLength(1);
  });

  it('6. is never read on another CLI', async () => {
    const b = bench({ provider: 'claude' });
    b.show(FILE); await b.watch.tick();
    expect(b.posts).toEqual([]);
  });

  it('one agent\'s failed post does not keep the others from being told', async () => {
    const b = bench();
    b.fleet.push({ id: 'b2', provider: 'antigravity', status: 'running', currentSessionId: 's9' });
    const told: string[] = [];
    const watch = new AgyDialogWatch({ agents: () => b.fleet, dialogTitle: () => FILE, now: () => 1, post: async (id) => { if (id === 'ag') throw new Error('no port'); told.push(id); Object.assign(b.fleet[1], { status: 'waiting', waitingReason: 'permission' }); } });
    await watch.tick(); await watch.tick();
    expect(told).toEqual(['b2']);
  });
});
