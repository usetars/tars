'use client';

import { useEffect, useState } from 'react';
import type { PermissionDecisionEntry } from '@/types/electron';
import { addDecision } from '@/lib/permission-decisions';
import { ipcReason } from '@/lib/ipc-error';

export interface PermissionDecisionsState {
  entries: PermissionDecisionEntry[];
  /** Read once: until then the list says nothing, rather than none. */
  loaded: boolean;
  /** Why the register could not be read, in main's words. */
  error?: string;
}

/**
 * The register of decisions on workers' questions (BAC-906): who decided, what, when, and whether it reached the CLI,
 * newest first. One agent's when `agentId` is given; else every agent's that `accept` keeps (a project's team). Read
 * once, then each decision as main writes it (agent.onPermissionDecided), each once, at most `limit`.
 */
export function usePermissionDecisions(opts: {
  agentId?: string;
  accept?: (entry: PermissionDecisionEntry) => boolean;
  limit?: number;
  enabled?: boolean;
}): PermissionDecisionsState {
  const { agentId, accept, limit = 50, enabled = true } = opts;
  const [state, setState] = useState<PermissionDecisionsState>({ entries: [], loaded: false });

  useEffect(() => {
    if (!enabled) return;
    const api = window.electronAPI?.agent;
    let live = true;
    const keep = (entry: PermissionDecisionEntry) => !accept || accept(entry);
    const add = (list: PermissionDecisionEntry[], entry: PermissionDecisionEntry) =>
      keep(entry) ? addDecision(list, entry, { agentId, limit }) : list;
    setState({ entries: [], loaded: false });
    if (!api?.permissionDecisions) {
      setState({ entries: [], loaded: true, error: 'this window cannot ask Tars for them' });
      return;
    }
    // An event that arrives before the read is kept, and the read merged into it.
    let early: PermissionDecisionEntry[] = [];
    let read = false;
    const off = api.onPermissionDecided?.((entry) => {
      if (!live) return;
      if (!read) { early = add(early, entry); return; }
      setState(prev => ({ ...prev, entries: add(prev.entries, entry) }));
    });
    api.permissionDecisions(agentId ? { agentId, limit } : { limit })
      .then(list => {
        if (!live) return;
        read = true;
        setState({ entries: [...list, ...early].reduce(add, [] as PermissionDecisionEntry[]), loaded: true });
      })
      .catch((err: unknown) => {
        if (!live) return;
        read = true;
        setState({ entries: early, loaded: true, error: ipcReason(err, 'the call failed') });
      });
    return () => {
      live = false;
      off?.();
    };
  }, [agentId, accept, limit, enabled]);

  return state;
}
