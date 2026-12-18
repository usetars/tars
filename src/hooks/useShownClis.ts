'use client';

import { useCallback, useEffect, useState } from 'react';
import type { AgentStatus, CliKeyState } from '@/types/electron';
import { shownClis } from '@/lib/clis';

/**
 * The CLIs Settings > Providers and Settings > CLI Paths list (shownClis), from the keys saved and the fleet, both read
 * as the page opens. `keys` is null until they are read; `readKeys` reads them again, once one is set or cleared.
 */
/** Sent on the window after a coding agent's key is saved or cleared (Settings/CliPanels.tsx). */
export const CLI_KEYS_CHANGED = 'tars:cli-keys-changed';

export function useShownClis() {
  const [keys, setKeys] = useState<CliKeyState[] | null>(null);
  const [agents, setAgents] = useState<AgentStatus[] | null>(null);
  const readKeys = useCallback(async () => {
    const list = await window.electronAPI?.cliKeys?.list().catch(() => null);
    setKeys(list ?? []);
  }, []);
  useEffect(() => { void readKeys(); }, [readKeys]);
  // A key saved or cleared anywhere in the window (Settings' coding agents block) is read again here too: two blocks
  // of one page show the same list (Program location under AI providers).
  useEffect(() => {
    const again = () => { void readKeys(); };
    window.addEventListener(CLI_KEYS_CHANGED, again);
    return () => window.removeEventListener(CLI_KEYS_CHANGED, again);
  }, [readKeys]);
  useEffect(() => {
    let live = true;
    window.electronAPI?.agent?.list()
      .then((list) => { if (live) setAgents(list); })
      .catch(() => { /* Not read: what the keys say decides alone. */ });
    return () => { live = false; };
  }, []);
  return { clis: shownClis(keys, agents), keys, readKeys };
}
