'use client';

import { useEffect } from 'react';
import { useSetupPrograms } from '@/hooks/useSetupPrograms';
import type { Starting } from '@/lib/starting-cli';

/**
 * Reads what a new agent opens on, while it is mounted, and draws nothing. For a dialog kept in the page closed: the
 * programs are looked for when it opens, not with every page.
 */
export function StartingReader({ onRead }: { onRead: (starting: Starting) => void }) {
  const { pending, run } = useSetupPrograms().starting;
  const { provider, model, endpointId } = run ?? {};
  useEffect(() => {
    onRead({ pending, run: provider ? { provider, ...(model ? { model } : {}), ...(endpointId ? { endpointId } : {}) } : null });
  }, [onRead, pending, provider, model, endpointId]);
  return null;
}
