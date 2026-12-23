import type { CliKeyId, CliKeyState } from '@/types/electron';

/**
 * The command-line agents Tars runs, one list for every page that names them:
 * Settings > Agents, the setup assistant and New agent (2.0.4, the
 * maintainer's request of 18/10). Pages kept their own lists, and they drifted:
 * Grok was in CLI Paths and not in Providers, and Qwen Code was listed under
 * `qwen-code` where its command is `qwen`.
 */
export interface CliDef {
  id: string;
  name: string;
  /** The command a terminal runs. */
  command: string;
  /** Tars's provider for it (src/lib/providers.ts), null until Tars drives it. */
  provider: string | null;
  /** Its key in Settings (the cliKeys of PR 459), null for Claude Code, which signs in with its account. */
  keyId: CliKeyId | null;
  /** Its field in Settings > CLI Paths, null when it has none yet. */
  pathKey: string | null;
  /** Listed so the user knows it is planned; Tars does not drive it yet. */
  soon?: true;
  /** Takes no new agent (electron/providers/not-offered.ts): Settings lists it only as shownClis says. */
  retired?: true;
}

export const CLIS: readonly CliDef[] = [
  { id: 'claude', name: 'Claude Code', command: 'claude', provider: 'claude', keyId: null, pathKey: 'claude' },
  { id: 'codex', name: 'Codex', command: 'codex', provider: 'codex', keyId: 'codex', pathKey: 'codex' },
  { id: 'qwen-code', name: 'Qwen Code', command: 'qwen', provider: 'qwen-code', keyId: 'qwen-code', pathKey: 'qwencode' },
  { id: 'gemini', name: 'Gemini CLI', command: 'gemini', provider: 'gemini', keyId: 'gemini', pathKey: 'gemini', retired: true },
  // Google's Antigravity CLI: signed in with the user's Google account in its terminal, no key from Tars.
  { id: 'antigravity', name: 'Antigravity', command: 'agy', provider: 'antigravity', keyId: null, pathKey: 'antigravity' },
  { id: 'grok', name: 'Grok', command: 'grok', provider: 'grok', keyId: 'grok', pathKey: 'grok' },
  { id: 'opencode', name: 'OpenCode', command: 'opencode', provider: 'opencode', keyId: 'opencode', pathKey: 'opencode' },
  { id: 'kilo', name: 'Kilo', command: 'kilo', provider: 'kilo', keyId: 'kilo', pathKey: 'kilo' },
  { id: 'pi', name: 'Pi', command: 'pi', provider: 'pi', keyId: 'pi', pathKey: 'pi' },
  { id: 'amp', name: 'Amp', command: 'amp', provider: 'amp', keyId: 'amp', pathKey: 'amp' },
  { id: 'cursor', name: 'Cursor', command: 'cursor-agent', provider: null, keyId: null, pathKey: null, soon: true },
  { id: 'copilot', name: 'GitHub Copilot', command: 'copilot', provider: null, keyId: null, pathKey: null, soon: true },
  { id: 'devin', name: 'Devin', command: 'devin', provider: null, keyId: null, pathKey: null, soon: true },
  { id: 'vibe', name: 'Mistral Vibe', command: 'vibe', provider: null, keyId: null, pathKey: null, soon: true },
  { id: 'omp', name: 'oh-my-pi', command: 'omp', provider: null, keyId: 'omp', pathKey: null, soon: true },
  { id: 'cline', name: 'Cline CLI', command: 'cline', provider: null, keyId: 'cline', pathKey: null, soon: true },
];

/**
 * The CLIs Settings lists: one that takes no new agent only while an agent is on it, or a key is saved for it, which
 * its user must be able to clear. Neither read yet, it is not listed.
 */
export function shownClis(
  keys: readonly Pick<CliKeyState, 'id' | 'hasKey'>[] | null,
  agents: readonly { provider?: string }[] | null,
): CliDef[] {
  return CLIS.filter((c) => !c.retired
    || !!keys?.some((k) => k.id === c.keyId && k.hasKey)
    || !!agents?.some((a) => a.provider === c.provider));
}

export function cliById(id: string): CliDef | undefined {
  return CLIS.find((c) => c.id === id);
}

/** The name the window gives a CLI: written above, and nowhere else. */
export function cliName(id: string): string {
  return cliById(id)?.name ?? id;
}

export function cliForProvider(provider: string): CliDef | undefined {
  return CLIS.find((c) => c.provider === provider);
}
