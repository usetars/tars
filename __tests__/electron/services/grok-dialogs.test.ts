import { describe, it, expect } from 'vitest';
import { GrokDialogWatch, type GrokAgent } from '../../../electron/services/grok-dialogs';

/**
 * A Grok agent at a permission card reads as waiting for an answer (BAC-914; services/grok-dialogs.ts).
 *
 * grok fires a Notification naming its permission prompt and no hook Tars can answer from: its card waits on the
 * screen (core/terminal-mirror.ts grokDialogOnScreen), and an agent read running while it waited. The watch reads
 * the screen and posts what Claude Code's PermissionRequest hook posts, then, once the card is gone, what a tool that
 * ran posts. Unlike agy, grok's card is answered by a key Tars types into it: while Tars types and grok redraws, the
 * agent may still read waiting/permission with the same card, and telling it again would drop the held question.
 *
 * The ways it fails, written before the code:
 * 1. A card is not told, or told at every tick.
 * 2. The same card is told again while the agent reads waiting/permission (as it does while an answer is typed),
 *    dropping the question its lead is answering.
 * 3. Answered, the agent stays waiting; or it is put back to running after its turn ended, or its terminal went.
 * 4. A card of an agent that runs nothing (its screen left as it was, the agent stopped) is told.
 * 5. A second card right after the first keeps the first one's words.
 * 6. An agent with no session yet is posted for, which the route refuses; its card must be told once it has one.
 * 7. Another CLI's agent is read.
 * 8. A second card with the same title and the same block, after a new permission_prompt notification, is taken for
 *    the first one and never told: no running then waiting, and no question held.
 */

function bench(first: Partial<GrokAgent> = {}) {
  const agent: GrokAgent = { id: 'gr', provider: 'grok', status: 'running', currentSessionId: 's1', ...first };
  const fleet = [agent];
  const posts: Array<Record<string, unknown>> = [];
  let screen: string | undefined;
  let epoch = 0;
  const watch = new GrokDialogWatch({
    agents: () => fleet, dialogTitle: () => screen, promptEpoch: () => epoch, now: () => 1000,
    // As the hooks route does: the status moves as posted.
    post: async (agentId, { body }) => { posts.push({ agentId, ...body }); agent.status = body.status as string; agent.waitingReason = body.waiting_reason as string | undefined; },
  });
  return { agent, fleet, posts, watch, show: (s: string | undefined) => { screen = s; }, prompt: () => { epoch += 1; } };
}
const EDIT = 'Allow Edit to /work/a.txt?';
const COMMAND = 'Allow Running `date`?';

describe("a grok permission card", () => {
  it('1. is told once, with what it asks about', async () => {
    const b = bench();
    await b.watch.tick();
    expect(b.posts).toEqual([]);
    b.show(EDIT);
    await b.watch.tick(); await b.watch.tick(); await b.watch.tick();
    expect(b.posts).toEqual([{ agentId: 'gr', agent_id: 'gr', session_id: 's1', status: 'waiting', waiting_reason: 'permission', tool_name: 'grok', tool_input: { command: EDIT }, opened_at: 1000 }]);
  });

  it('2. the same card while it reads waiting/permission is not told again', async () => {
    const b = bench();
    b.show(EDIT); await b.watch.tick();
    expect(b.agent.status).toBe('waiting');
    b.show(EDIT); await b.watch.tick(); await b.watch.tick();
    expect(b.posts).toHaveLength(1);
  });

  it('3. answered, the agent runs again, once', async () => {
    const b = bench();
    b.show(EDIT); await b.watch.tick();
    b.show(undefined); await b.watch.tick(); await b.watch.tick();
    expect(b.posts.slice(1)).toEqual([{ agentId: 'gr', agent_id: 'gr', session_id: 's1', status: 'running' }]);
  });

  it.each(['idle', 'stopped', 'error', 'asleep'])('3. is not put back to running when it is %s by then', async (status) => {
    const b = bench();
    b.show(EDIT); await b.watch.tick();
    b.agent.status = status; b.agent.waitingReason = undefined;
    b.show(undefined); await b.watch.tick(); await b.watch.tick();
    expect(b.posts).toHaveLength(1);
  });

  it('3. nor a new session by the last one\'s card', async () => {
    const b = bench();
    b.show(EDIT); await b.watch.tick();
    b.agent.currentSessionId = 's2'; b.agent.status = 'running'; b.agent.waitingReason = undefined;
    b.show(undefined); await b.watch.tick();
    expect(b.posts).toHaveLength(1);
  });

  it.each(['idle', 'stopped', 'asleep'])('4. a screen left by an agent that is %s is no card', async (status) => {
    const b = bench({ status });
    b.show(EDIT); await b.watch.tick();
    expect(b.posts).toEqual([]);
  });

  it('5. a second card has its own words', async () => {
    const b = bench();
    b.show(EDIT); await b.watch.tick();
    b.show(COMMAND); await b.watch.tick(); await b.watch.tick();
    expect(b.posts.map(p => [p.status, (p.tool_input as { command?: string } | undefined)?.command])).toEqual([['waiting', EDIT], ['running', undefined], ['waiting', COMMAND]]);
  });

  it('8. a second card with the same title and block is told when a new prompt arrives', async () => {
    const b = bench();
    b.show(EDIT); await b.watch.tick();
    b.agent.status = 'running'; b.agent.waitingReason = undefined;
    b.prompt();
    b.show(EDIT); await b.watch.tick();
    expect(b.posts.map(p => [p.status, (p.tool_input as { command?: string } | undefined)?.command])).toEqual([['waiting', EDIT], ['running', undefined], ['waiting', EDIT]]);
  });

  it('6. waits for the session, then is told', async () => {
    const b = bench({ currentSessionId: undefined });
    b.show(EDIT); await b.watch.tick();
    expect(b.posts).toEqual([]);
    b.agent.currentSessionId = 's1'; await b.watch.tick();
    expect(b.posts).toHaveLength(1);
  });

  it('7. is never read on another CLI', async () => {
    const b = bench({ provider: 'claude' });
    b.show(EDIT); await b.watch.tick();
    expect(b.posts).toEqual([]);
  });

  it('one agent\'s failed post does not keep the others from being told', async () => {
    const b = bench();
    b.fleet.push({ id: 'b2', provider: 'grok', status: 'running', currentSessionId: 's9' });
    const told: string[] = [];
    const watch = new GrokDialogWatch({ agents: () => b.fleet, dialogTitle: () => EDIT, now: () => 1, post: async (id) => { if (id === 'gr') throw new Error('no port'); told.push(id); Object.assign(b.fleet[1], { status: 'waiting', waitingReason: 'permission' }); } });
    await watch.tick(); await watch.tick();
    expect(told).toEqual(['b2']);
  });
});
