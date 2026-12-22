import type { AgentProvider } from '../types';
import { getProvider } from './index';

/**
 * Claude Code's auto mode asks Anthropic's server-side classifier whether each
 * tool call is safe. An inference endpoint is not Anthropic and answers no
 * such request, so a Claude Code agent in auto mode on an endpoint froze: its
 * last response never reached its transcript, no request followed, and Tars
 * showed it running (BAC-964). Tars cannot answer the classifier on the
 * endpoint's behalf, so it refuses that one combination, naming the modes
 * that work instead.
 */
export function endpointAutoRefusal(
  provider: string | null | undefined,
  permissionMode: string | null | undefined,
  endpointId: string | null | undefined,
): string | null {
  if (!endpointId || permissionMode !== 'auto') return null;
  const id = getProvider((provider ?? undefined) as AgentProvider | undefined).id;
  if (id !== 'claude') return null;
  return 'Claude Code auto mode cannot run on an inference endpoint: auto mode sends each tool call to Anthropic\'s server classifier, and an endpoint does not answer it, so the turn freezes. Use bypass or normal mode instead.';
}
