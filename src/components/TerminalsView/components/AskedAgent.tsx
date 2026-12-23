'use client';

import { useEffect } from 'react';
import { useSearchParams } from 'next/navigation';
import { AGENT_PARAM } from '@/lib/open-agent';

/**
 * Reads the agent the Workspace was opened on from its address, once: the address is put back to the Workspace's own, so
 * the same row clicked again asks again, and a reload does not.
 */
export default function AskedAgent({ onAsked }: { onAsked: (agentId: string) => void }) {
  const asked = useSearchParams().get(AGENT_PARAM);
  useEffect(() => {
    if (!asked) return;
    onAsked(asked);
    window.history.replaceState(null, '', window.location.pathname);
  }, [asked, onAsked]);
  return null;
}
