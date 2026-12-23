'use client';

import { useState } from 'react';
import Link from 'next/link';
import { AgentMark, Button } from '@/components/ui';
import { StateMark } from '@/components/NewShell/SidebarRow';
import { agentSays, rowAction } from '@/lib/home';
import { ipcReason } from '@/lib/ipc-error';
import { agentHref } from '@/lib/open-agent';
import type { SidebarRow } from '@/lib/sidebar-rows';
import { useStore } from '@/store';
import type { AgentStatus } from '@/types/electron';

/**
 * One agent of the project beside the conversation, or a chat of it (5.01, 5.11, 5.12 of design/b/shell-home.pen): its
 * mark, its name, its CLI and its state, then what it says, and what can be done about a failure.
 */
export function HomeRow({ row, agent, now }: { row: SidebarRow; agent: AgentStatus | undefined; now: number }) {
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const requestMore = useStore(s => s.requestMore);
  const action = agent ? rowAction(agent) : null;
  const says = agent ? agentSays(agent, new Date(now)) : '';

  const restart = async (id: string) => {
    setBusy(true);
    setRefused(null);
    try {
      const answer = await window.electronAPI?.agent?.restart?.(id);
      if (!answer?.success) setRefused(answer?.error || 'this window cannot restart an agent');
    } catch (error) {
      setRefused(ipcReason(error, 'the call failed'));
    }
    setBusy(false);
  };

  return (
    <li data-home-row={row.id} className="border-t border-border">
      <Link href={row.kind === 'agent' ? agentHref(row.agentId) : `/chats?chat=${encodeURIComponent(row.chat.id)}`} className="group block py-5 focus-visible:-outline-offset-2">
        <span className="flex items-center gap-2.5 min-w-0">
          <AgentMark name={row.title} orchestrator={agent?.role === 'orchestrator' && row.kind === 'agent'} />
          <span className="min-w-0 truncate text-[16px] leading-[1.45] font-medium text-foreground group-hover:underline">{row.title}</span>{' '}
          <span className="hidden min-[1500px]:block flex-1 min-w-0 truncate font-mono text-[11.5px] text-text-muted">{row.sub}</span>
          <span className="flex-1 min-[1500px]:hidden" />
          <StateMark state={row.state} />
        </span>{' '}
        <span className="block min-[1500px]:hidden mt-1 truncate font-mono text-[11.5px] text-text-muted">{row.sub}</span>{' '}
        {says && <span data-volatile title={says} className="mt-2 line-clamp-2 text-[15px] leading-[1.45] text-text-secondary [overflow-wrap:anywhere]">{says}</span>}
      </Link>
      {action && agent && (
        <div className="-mt-2 pb-5 flex flex-col items-start gap-2">
          {action === 'resources'
            ? <Button size="sm" onClick={() => requestMore('resources')}>Open Resources</Button>
            : <Button size="sm" className="max-w-full" disabled={busy} onClick={() => void restart(agent.id)}><span className="min-w-0 truncate">Restart {row.title}</span></Button>}
          {refused && <p role="alert" className="text-[13px] text-text-secondary [overflow-wrap:anywhere]">Not restarted: {refused.replace(/[.\s]+$/, '')}.</p>}
        </div>
      )}
    </li>
  );
}
