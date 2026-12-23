import { getAllProviders, isValidProvider } from './index';
import { quoted } from '../utils/reveal';

/**
 * Providers that take no new agent, each with the reason an agent or a window that asks for one reads. They stay in the
 * registry: an agent already on one keeps it, and starts, resumes and is billed as before.
 *
 * Gemini CLI (2.1.0, the owner's order of 2026-12-16): Google said on 2026-05-19 that it stops serving free, AI Pro and
 * AI Ultra accounts on 2026-06-18, and points to the Antigravity CLI. A paid Gemini key or a company licence still
 * works. The window's own lists leave it out by the same id (src/lib/providers.ts and src/lib/clis.ts, `retired`).
 *
 * The old Custom (OpenAI-compatible) (2.1.0, the owner's order of 2026-12-18: one place for a model server of one's
 * own): Claude Code through Tars's translator on one address (customOpenAI*). Its name is now the model servers', in
 * Settings > AI providers. Its settings stay as they are, and its agents keep running on them; nothing is moved.
 */
const NOT_OFFERED: Readonly<Record<string, string>> = {
  gemini: 'Gemini CLI takes no new agent in Tars: since 18 June 2026 Google no longer serves it to free, AI Pro and AI Ultra accounts. '
    + 'Use the Antigravity CLI, which Google points to instead (provider antigravity)',
  'custom-openai': 'Custom (OpenAI-compatible) is now your model servers, in Settings > AI providers',
};

/** Why an agent may not be put on this provider, or null. `current` is the provider it is on: it may keep that one. */
export function notOfferedRefusal(provider: string | null | undefined, current?: string | null): string | null {
  if (!provider || provider === current || !Object.hasOwn(NOT_OFFERED, provider)) return null;
  return NOT_OFFERED[provider];
}

/** The providers a new agent may have, by id. */
export function offeredProviderIds(): string[] {
  return getAllProviders().map(p => p.id).filter(id => !Object.hasOwn(NOT_OFFERED, id));
}

/**
 * Why nothing may be kept on this CLI, an agent, a template or a team's member, or null (3.0.0: no CLI is the main
 * one). A CLI is always named, and is one Tars knows: a missing or unknown one was read as Claude Code, so an agent
 * could run another CLI than the one asked for with nothing said. With no final stop: the caller ends the sentence.
 */
export function unknownCliRefusal(provider: unknown): string | null {
  if (provider === undefined || provider === null || provider === '') return 'Choose the CLI this agent runs on';
  return typeof provider === 'string' && isValidProvider(provider) ? null : `Tars does not know the CLI ${quoted(provider)}`;
}
