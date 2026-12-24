'use client';

import { useCallback, useState } from 'react';
import type { ReactNode } from 'react';
import { Square } from 'lucide-react';
import { CloseButton } from '@/components/Projects/ProjectMenu';
import { Button, DialogShell } from '@/components/ui';
import type { AgentStatus } from '@/types/electron';
import { runOf } from './AgentRow';

/** Asked before an agent whose field holds text is stopped (8.50 of design/b/projects.pen): that text goes with it. */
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

/** What a page's Stop, Start and Wake buttons run, once asked where a stop would lose text; and the window that asks. */
export function useStopAsk(run: (agent: AgentStatus) => void): { run: (agent: AgentStatus) => void; asking: boolean; dialog: ReactNode } {
  const [asked, setAsked] = useState<AgentStatus | null>(null);
  const ask = useCallback((agent: AgentStatus) => {
    if (agent.fieldText && runOf(agent) === 'stop') setAsked(agent);
    else run(agent);
  }, [run]);
  return {
    run: ask,
    asking: !!asked,
    dialog: asked && <StopDialog agent={asked} onClose={() => setAsked(null)} onStop={() => { setAsked(null); run(asked); }} />,
  };
}
