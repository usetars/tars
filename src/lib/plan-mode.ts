import type { AgentPermissionMode, TeamPermissionMode } from '@/types/agent';
import type { AgentProvider } from '@/types/electron';
import { PROVIDER_REGISTRY } from './providers';

/**
 * Where an agent's permission selectors offer plan (frames: `Permissions · plan
 * mode · states`). PR B (#364) launches claude with --permission-mode plan,
 * and Qwen Code (PR 461) qwen with --approval-mode plan, and the Antigravity CLI agy with --mode plan (2.0.7); the other CLIs, the API-key providers among them, read plan as normal, the
 * narrowest they have. The main process launches an agent with no provider, or
 * with one it does not know, as claude.
 */
export function hasPlanMode(provider: string | null | undefined): boolean {
  if (!provider || provider === 'claude' || provider === 'qwen-code' || provider === 'antigravity' || provider === 'kilo') return true;
  return !PROVIDER_REGISTRY.some(def => def.id === provider);
}

/** The mode an agent keeps when its provider changes: plan falls back to manual where it would not run. */
export function modeForProvider(mode: AgentPermissionMode, provider: string | null | undefined): AgentPermissionMode {
  return mode === 'plan' && !hasPlanMode(provider) ? 'normal' : mode;
}

/** What a dimmed plan says, as its title. */
export function noPlanReason(provider: string | null | undefined): string {
  const label = PROVIDER_REGISTRY.find(def => def.id === provider)?.label ?? provider ?? 'This CLI';
  return `${label} has no plan mode here: plan would run as manual.`;
}

/** The mode a template keeps, which has no plan: plan is saved as manual, the narrowest of the three. */
export function templateModeOf(mode: AgentPermissionMode): TeamPermissionMode {
  return mode === 'plan' ? 'normal' : mode;
}

/**
 * Whether a program asks before it acts in normal, as Tars launches it (electron/providers/). Amp and Pi have no such
 * mode of their own ("Amp does not ask for approval before running tools", ampcode.com/docs/tools; pi's
 * docs/security.md), and OpenCode lets everything through unless the user's own rules ask. A provider is answered for
 * here, or the code does not compile.
 */
const ASKS_FIRST: Record<AgentProvider, boolean> = {
  claude: true, local: true, codex: true, gemini: true, antigravity: true, grok: true, kilo: true,
  'qwen-code': true, openrouter: true, deepseek: true, mimo: true, moonshot: true, qwen: true, zhipu: true, minimax: true,
  nvidia: true, 'nous-portal': true, ollama: true, venice: true, 'ollama-cloud': true, 'custom-openai': true,
  amp: false, opencode: false, pi: false,
};

/** `undefined` for an id nobody answered for. No provider is Claude Code. */
export function asksFirst(provider: string | null | undefined): boolean | undefined {
  return ASKS_FIRST[(provider || 'claude') as AgentProvider];
}

export const NEVER_ASKS = 'Never asks before acting';

/** What manual says of these providers when one never asks, naming it when the others do ask; null when all ask. */
export function neverAsksLine(providers: ReadonlyArray<string | null | undefined>): string | null {
  const silent = [...new Set(providers.filter(id => asksFirst(id) === false))];
  if (silent.length === 0) return null;
  if (providers.every(id => asksFirst(id) === false)) return NEVER_ASKS;
  return `${NEVER_ASKS}: ${silent.map(id => PROVIDER_REGISTRY.find(def => def.id === id)?.label ?? id).join(', ')}`;
}
