import { grokDialogOnScreen } from '../core/terminal-mirror';
import type { HookPost } from './codex-sessions';

/**
 * The grok CLI's permission card, told to Tars the way Claude Code's hooks tell its own (BAC-914).
 *
 * grok fires a Notification for its permission prompt (`permission_prompt`, measured 0.1 s after PreToolUse) and no
 * hook Tars can answer it from: in normal mode its card waits on the screen, and an agent read `running` while it
 * waited. Its screen is the one place it says so (grokDialogOnScreen, core/terminal-mirror.ts). While a turn is open,
 * this reads it and posts, as the agent's terminal and with that terminal's token, what permission-request.sh posts,
 * then, once the card is gone, what a tool that ran posts: the hook routes decide what happens (hooks-routes.ts), as
 * for a codex approval (codex-sessions.ts) and agy's questions (agy-dialogs.ts). The answer is typed by
 * services/screen-questions.ts, never here; grok-dialogs.test.ts says each way this goes wrong.
 */

export interface GrokAgent {
  id: string;
  provider?: string;
  status: string;
  waitingReason?: string;
  currentSessionId?: string;
}

export interface GrokDialogWatchDeps {
  agents: () => Iterable<GrokAgent>;
  /** The card on the agent's screen, as one line, or undefined. */
  dialogTitle: (agentId: string) => string | undefined;
  /** How many permission_prompt notifications grok fired for this agent: each one is a new card, even with the same words. */
  promptEpoch?: (agentId: string) => number;
  post: (agentId: string, post: HookPost) => Promise<void>;
  now: () => number;
}

const promptEpochs = new Map<string, number>();

/** A permission_prompt notification from grok: a new card on its screen, distinct from an identical one before it. */
export function noteGrokPermissionPrompt(agentId: string): void {
  promptEpochs.set(agentId, (promptEpochs.get(agentId) ?? 0) + 1);
}

/** How many permission_prompt notifications grok fired for this agent so far. */
export function grokPromptEpoch(agentId: string): number {
  return promptEpochs.get(agentId) ?? 0;
}

export class GrokDialogWatch {
  /** The card told of each agent, its session, and the prompt notification it came from. */
  private readonly told = new Map<string, { title: string; sessionId: string; epoch: number }>();

  constructor(private readonly deps: GrokDialogWatchDeps) {}

  async tick(): Promise<void> {
    const seen = new Set<string>();
    for (const agent of this.deps.agents()) {
      if (agent.provider !== 'grok') continue;
      seen.add(agent.id);
      try {
        await this.look(agent);
      } catch (err) {
        console.warn(`[grok-dialogs] ${agent.id}'s card not told:`, err instanceof Error ? err.message : err);
      }
    }
    for (const id of [...this.told.keys()]) if (!seen.has(id)) this.told.delete(id);
  }

  private async look(agent: GrokAgent): Promise<void> {
    const sessionId = agent.currentSessionId;
    const waiting = agent.status === 'waiting' && agent.waitingReason === 'permission';
    // The turn ended, the agent stopped, or it is another session: the card went with it, and its end is told already.
    if (this.told.has(agent.id) && (this.told.get(agent.id)!.sessionId !== sessionId || (agent.status !== 'running' && !waiting))) {
      this.told.delete(agent.id);
    }
    if (!sessionId || !(agent.status === 'running' || waiting)) return;
    const told = this.told.get(agent.id);
    const title = this.deps.dialogTitle(agent.id);
    const epoch = this.deps.promptEpoch?.(agent.id) ?? 0;
    // The card already told is still the one on the screen, answered or not: a key typed into it must not be taken as
    // a new question and told again while grok redraws (unlike agy, grok's card is answered by a key Tars types).
    if (told && told.title === title && told.epoch === epoch) return;
    if (told) {
      this.told.delete(agent.id);
      await this.post(agent.id, sessionId, { status: 'running' });
    }
    if (!title) return;
    await this.post(agent.id, sessionId, {
      status: 'waiting', waiting_reason: 'permission', tool_name: 'grok', tool_input: { command: title }, opened_at: this.deps.now(),
    });
    this.told.set(agent.id, { title, sessionId, epoch });
  }

  private post(agentId: string, sessionId: string, body: Record<string, unknown>): Promise<void> {
    return this.deps.post(agentId, { path: '/api/hooks/status', body: { agent_id: agentId, session_id: sessionId, ...body } });
  }
}

let timer: ReturnType<typeof setInterval> | undefined;

/** Reads the grok agents' screens every second: a look at cells already in memory, for the agents in a turn alone. */
export function startGrokDialogWatch(deps: Omit<GrokDialogWatchDeps, 'now'>): void {
  if (timer) return;
  const watch = new GrokDialogWatch({ ...deps, now: () => Date.now() });
  let running = false;
  timer = setInterval(() => {
    if (running) return;
    running = true;
    watch.tick().catch(err => console.warn('[grok-dialogs] a tick failed:', err)).finally(() => { running = false; });
  }, 1000);
  timer.unref?.();
}
