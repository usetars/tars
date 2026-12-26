'use client';

import { useCallback, useSyncExternalStore } from 'react';
import { Button } from '@/components/ui';
import { pressTools, subscribeTools, toolsButton, toolsOf, type ShownTools } from '@/lib/agent-tools';

const onServer = () => undefined;

/** This agent's tools when they are not known to work, or undefined. */
export function useAgentTools(agentId: string): ShownTools | undefined {
  const snapshot = useCallback(() => toolsOf(agentId), [agentId]);
  return useSyncExternalStore(subscribeTools, snapshot, onServer);
}

/** The line's ink: an error once they are cut or a restart failed, muted while they come back or nothing is known. */
export const toolsInk = (tools: ShownTools): string =>
  tools.failed || tools.state === 'cut' ? 'text-status-error' : 'text-text-secondary';

/** Retry, or Restart for a CLI only a restart helps, beside the line that says its tools are cut. */
export function AgentToolsButton({ agentId, tools }: { agentId: string; tools: ShownTools }) {
  const word = toolsButton(tools);
  if (!word) return null;
  return (
    <Button
      size="sm"
      className="shrink-0"
      disabled={tools.busy}
      onMouseDown={e => e.stopPropagation()}
      onClick={e => { e.stopPropagation(); void pressTools(agentId); }}
    >
      {word}
    </Button>
  );
}
