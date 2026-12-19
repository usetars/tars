'use client';

import { useEffect, useState } from 'react';
import type { EndpointProxyState } from '@/types/electron';

/**
 * The line across the top of the main column while the endpoint proxy is retrying its loopback port (API_PORT + 2) or
 * after it gave up, the same minimal notice as the data folder's. No endpoint agent starts until the proxy listens;
 * once it does, the line clears. Reuses the window's endpointProxy state channel (preload.ts, main.ts).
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

  if (!state || state.phase === 'listening' || state.phase === 'stopped') return null;
  const port = state.port;
  const text = state.phase === 'failed'
    ? `Endpoint proxy: could not listen on port ${port}; no endpoint agent starts until it is free.`
    : state.phase === 'retrying'
      ? `Endpoint proxy: port ${port} is in use; retrying (attempt ${state.attempts}/${state.maxAttempts}).`
      : `Endpoint proxy: starting on port ${port}.`;

  return (
    <div role="status" aria-label="Endpoint proxy" className={`flex items-center gap-2 h-[26px] pl-3 pr-1 bg-secondary border-b border-border overflow-hidden ${className}`}>
      <span className="w-1.5 h-1.5 shrink-0 bg-warning" />
      <p className="flex-1 min-w-0 flex items-center gap-[5px] text-[11px] leading-[1.4] truncate" title={state.lastError ?? text}>
        <span className="text-foreground shrink-0">Endpoint proxy:</span>
        <span className="text-text-secondary truncate">{text.replace(/^Endpoint proxy: /, '')}</span>
      </p>
    </div>
  );
}
