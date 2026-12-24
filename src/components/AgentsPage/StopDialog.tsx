'use client';

import { useCallback, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Square } from 'lucide-react';
import { CloseButton } from '@/components/Projects/ProjectMenu';
import { Button, DialogShell } from '@/components/ui';
import { stateOf } from '@/lib/project-counts';
import type { AgentStatus } from '@/types/electron';
import { runOf } from './AgentRow';

/**
 * Asked before an agent whose field holds text is stopped (8.50 of design/b/projects.pen), since that text goes with it, or
 * one Tars cannot tell about (8.53).
 */
export function StopDialog({ agent, onClose, onStop }: { agent: AgentStatus; onClose: () => void; onStop: () => void }) {
  return (
    <DialogShell
      width={640}
      title={`Stop ${agent.name || 'this agent'}?`}
      headerRight={<CloseButton onClose={onClose} />}
      onClose={onClose}
      footerRight={(
        <>
          <Button size="lg" onClick={onClose}>Cancel</Button>
          <Button size="lg" variant="danger" onClick={onStop}><Square aria-hidden className="w-4 h-4" />Stop</Button>
        </>
      )}
    >
      <p className="flex items-baseline gap-2.5 text-[14.5px] leading-[1.45] text-foreground">
        <span aria-hidden className="w-[7px] h-[7px] shrink-0 -translate-y-px bg-danger" />
        {agent.fieldText === 'text' ? 'The text left in its field will be lost.' : 'Text left in its field may be lost.'}
      </p>
    </DialogShell>
  );
}

/** What Tars is not sure about, for one at rest: asked of main, which reads what runs in its terminal. No answer is no certainty. */
async function unfinished(agent: AgentStatus): Promise<AgentStatus['fieldText'] | null> {
  const why = await Promise.resolve(window.electronAPI?.agent?.heldBack?.(agent.id)).catch(() => undefined);
  if (why === null || why === 'works') return null;
  return why === 'text' ? 'text' : 'unsure';
}

/**
 * What a page's Stop, Start and Wake buttons run, once asked where a stop would lose text, or may; and the window that asks.
 * Nothing is asked of an agent that works, or that asks something: its row says so.
 */
export function useStopAsk(run: (agent: AgentStatus) => void): { run: (agent: AgentStatus) => void; asking: boolean; dialog: ReactNode } {
  const [asked, setAsked] = useState<AgentStatus | null>(null);
  const looking = useRef(new Set<string>());
  const ask = useCallback(async (agent: AgentStatus) => {
    if (runOf(agent) !== 'stop') { run(agent); return; }
    if (agent.fieldText) { setAsked(agent); return; }
    if (['working', 'asks'].includes(stateOf(agent))) { run(agent); return; }
    if (looking.current.has(agent.id)) return;
    looking.current.add(agent.id);
    const fieldText = await unfinished(agent);
    looking.current.delete(agent.id);
    if (fieldText) setAsked({ ...agent, fieldText });
    else run(agent);
  }, [run]);
  return {
    run: ask,
    asking: !!asked,
    dialog: asked && <StopDialog agent={asked} onClose={() => setAsked(null)} onStop={() => { setAsked(null); run(asked); }} />,
  };
}
