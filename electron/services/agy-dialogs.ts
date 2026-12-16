import { ANTIGRAVITY_PROVIDER_ID } from './antigravity';
import type { HookPost } from './codex-sessions';

/**
 * The Antigravity CLI's permission questions, told to Tars the way Claude Code's hooks tell its own (2.0.8).
 *
 * agy has hooks for its turns and none for its questions: in normal mode it draws one before a file it creates and
 * before a command, and an agent read `running` while it waited for good (seen on the real agy 1.5.32, signed in, on
 * 2026-12-16). Its screen is the one place it says so (agyDialogOnScreen, core/terminal-mirror.ts). While a turn is
 * open, this reads it and posts, as the agent's terminal and with that terminal's token, what permission-request.sh
 * posts, then, once the question is gone, what a tool that ran posts: the hook routes decide what happens
 * (hooks-routes.ts), as for a codex approval (codex-sessions.ts). What is owed to the agent goes on waiting: nothing is
 * typed into an agy turn, nor into a dialog. agy-dialogs.test.ts says each way this goes wrong.
 */

export interface AgyAgent {
  id: string;
  provider?: string;
  status: string;
  waitingReason?: string;
  currentSessionId?: string;
}

export interface AgyDialogWatchDeps {
  agents: () => Iterable<AgyAgent>;
  /** The question on the agent's screen, as one line, or undefined. */
  dialogTitle: (agentId: string) => string | undefined;
  post: (agentId: string, post: HookPost) => Promise<void>;
  now: () => number;
}

export class AgyDialogWatch {
  /** The question told of each agent, and the session it was asked in. */
  private readonly told = new Map<string, { title: string; sessionId: string }>();

  constructor(private readonly deps: AgyDialogWatchDeps) {}

  async tick(): Promise<void> {
    const seen = new Set<string>();
    for (const agent of this.deps.agents()) {
      if (agent.provider !== ANTIGRAVITY_PROVIDER_ID) continue;
      seen.add(agent.id);
      try {
        await this.look(agent);
      } catch (err) {
        console.warn(`[agy-dialogs] ${agent.id}'s question not told:`, err instanceof Error ? err.message : err);
      }
    }
    for (const id of [...this.told.keys()]) if (!seen.has(id)) this.told.delete(id);
  }

  private async look(agent: AgyAgent): Promise<void> {
    const sessionId = agent.currentSessionId;
    const told = this.told.get(agent.id);
    const waiting = agent.status === 'waiting' && agent.waitingReason === 'permission';
    // The turn ended, the agent stopped, or it is another session: the question went with it, and its end is told already.
    if (told && (!waiting || told.sessionId !== sessionId)) this.told.delete(agent.id);
    if (!sessionId || !(agent.status === 'running' || waiting)) return;
    const asked = this.told.get(agent.id);
    const title = this.deps.dialogTitle(agent.id);
    if (asked && asked.title !== title) {
      this.told.delete(agent.id);
      await this.post(agent.id, sessionId, { status: 'running' });
    }
    if (title && asked?.title !== title) {
      await this.post(agent.id, sessionId, {
        status: 'waiting', waiting_reason: 'permission', tool_name: 'agy', tool_input: { command: title }, opened_at: this.deps.now(),
      });
      this.told.set(agent.id, { title, sessionId });
    }
  }

  private post(agentId: string, sessionId: string, body: Record<string, unknown>): Promise<void> {
    return this.deps.post(agentId, { path: '/api/hooks/status', body: { agent_id: agentId, session_id: sessionId, ...body } });
  }
}

let timer: ReturnType<typeof setInterval> | undefined;

/** Reads the agy agents' screens every second: a look at cells already in memory, for the agents in a turn alone. */
export function startAgyDialogWatch(deps: Omit<AgyDialogWatchDeps, 'now'>): void {
  if (timer) return;
  const watch = new AgyDialogWatch({ ...deps, now: () => Date.now() });
  let running = false;
  timer = setInterval(() => {
    if (running) return;
    running = true;
    watch.tick().catch(err => console.warn('[agy-dialogs] a tick failed:', err)).finally(() => { running = false; });
  }, 1000);
  timer.unref?.();
}
