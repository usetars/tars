'use client';

import { useEffect, useState } from 'react';
import type { EndpointProxyState } from '@/types/electron';

/** The bind attempt from which the line shows: about 3 s in, so an ordinary restart of Tars does not flash it. */
const SHOWN_FROM_ATTEMPT = 3;

/**
 * The line across the top of the main column while agents on a model server cannot start: the endpoint proxy retries
 * its port, or stopped trying (BAC-922, frames S2sGq and vPtLP). The words are the drawn ones; the port and the
 * attempts are in the log. The line of DataFolderNotice, with nothing to press. It goes once the proxy listens.
 */
export function EndpointProxyNotice({ className = '' }: { className?: string }) {
  const [state, setState] = useState<EndpointProxyState | null>(null);

  useEffect(() => {
    let live = true;
    const api = window.electronAPI?.endpointProxy;
    if (!api) return;
    const off = api.onStateChanged((next) => {
      if (live) setState(next);
    });
    api.state()
      .then((next) => { if (live) setState(next); })
      .catch(() => { /* an older main without the channel: no line */ });
    return () => { live = false; off?.(); };
  }, []);

  const failed = state?.phase === 'failed';
  if (!failed && !(state?.phase === 'retrying' && state.attempts >= SHOWN_FROM_ATTEMPT)) return null;
  const said = failed
    ? 'Agents that use them cannot start. Start one again to retry, or restart your computer.'
    : 'Agents that use them cannot start yet. Tars keeps trying on its own.';

  return (
    <div role="status" aria-label="Model servers" className={`flex items-center gap-2 h-[26px] pl-3 pr-1 bg-secondary border-b border-border overflow-hidden ${className}`}>
      <span className={`w-1.5 h-1.5 shrink-0 ${failed ? 'bg-danger' : 'bg-warning'}`} />
      <p className="flex-1 min-w-0 flex items-center gap-[5px] text-[11px] leading-[1.4] truncate" title={said}>
        <span className="text-foreground shrink-0">Model servers:</span>
        <span className="text-text-secondary truncate">{said}</span>
      </p>
    </div>
  );
}
