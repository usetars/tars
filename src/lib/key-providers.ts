/**
 * The hosted providers Tars runs with an API key, one list for every page that names them: Settings, Agents, and the
 * setup assistant. Claude Code is the program each runs on. Custom (OpenAI-compatible), a server of one's own, is not
 * one of them. The programs with a command of their own are src/lib/clis.ts's.
 */
export interface KeyProviderDef {
  /** Its provider's id (src/lib/providers.ts). */
  id: string;
  name: string;
  /** It has no key of its own: OpenRouter's reaches it (computeProviderAvailability). */
  throughOpenRouter?: true;
}

export const KEY_PROVIDERS: readonly KeyProviderDef[] = [
  { id: 'openrouter', name: 'OpenRouter' },
  { id: 'deepseek', name: 'DeepSeek' },
  { id: 'moonshot', name: 'MoonshotAI (Kimi)' },
  { id: 'mimo', name: 'MiMo (Xiaomi)', throughOpenRouter: true },
  { id: 'qwen', name: 'Qwen (Alibaba)', throughOpenRouter: true },
  { id: 'zhipu', name: 'Zai (GLM)' },
  { id: 'minimax', name: 'MiniMax' },
  { id: 'nvidia', name: 'NVIDIA NIM', throughOpenRouter: true },
  { id: 'nous-portal', name: 'Nous Portal', throughOpenRouter: true },
  { id: 'venice', name: 'Venice AI' },
  { id: 'ollama-cloud', name: 'Ollama Cloud' },
];

export function keyProviderName(id: string): string {
  return KEY_PROVIDERS.find((p) => p.id === id)?.name ?? id;
}
