'use client';

import { useCallback, useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { Settings } from 'lucide-react';
import { Button, PageHeader } from '@/components/ui';
import { sizeOf } from '@/lib/traces-format';
import { SessionsView } from './SessionsView';
import { SessionView } from './SessionView';
import { ExportDialog } from './ExportDialog';
import { useTraceStats } from './hooks';

/** Settings, Session recording: where the switches and everything under Advanced went (the map of 18 December). */
const RECORDING = '/settings?section=session-recording';
/** Its Advanced fold, opened by the link: the allowed models, the storage, the reader key and sharing. */
const ADVANCED = '/settings?section=session-recording-advanced';
/** The views of 2.1.0 whose settings moved under Advanced: a link to one of them lands there. */
const MOVED = ['storage', 'pairs', 'upload'];

/**
 * Traces: the sessions Tars recorded, kept on this computer (frames c3 3.11 and 3.12,
 * design/settings-1812/c3-permissions-traces.pen). No tabs and no settings any more: recording, sharing, the allowed
 * models, the storage and the reader key are Settings, Session recording. A session opens in ?session=.
 */
export function TracesPage() {
  const params = useSearchParams();
  const router = useRouter();
  const session = params.get('session');
  const [exporting, setExporting] = useState(false);
  const { stats } = useTraceStats();

  // An old link to Storage, Who may be traced or Upload: their settings live in Session recording now.
  const view = params.get('view');
  useEffect(() => { if (view && MOVED.includes(view)) router.replace(ADVANCED); }, [view, router]);

  const go = useCallback((next: { session?: string | null }) => {
    const url = new URL(window.location.href);
    url.searchParams.delete('view');
    if (next.session) url.searchParams.set('session', next.session);
    else url.searchParams.delete('session');
    router.replace(`${url.pathname}${url.search}`, { scroll: false });
  }, [router]);

  const subtitle = stats ? `${stats.sessions} session${stats.sessions === 1 ? '' : 's'}${stats.sessions > 0 ? ` · ${sizeOf(stats.bytes)} on this computer` : ''}` : undefined;
  return (
    <div className="flex flex-col h-full min-h-0 overflow-x-clip">
      <PageHeader
        title="Traces"
        subtitle={subtitle}
        actions={<>
          <Button onClick={() => router.push(RECORDING)}><Settings className="w-3.5 h-3.5" />Session recording</Button>
          <Button disabled={!stats || stats.sessions === 0} onClick={() => setExporting(true)}>Export</Button>
        </>}
      />
      <div className="flex flex-col flex-1 min-h-0">
        {session
          ? <SessionView traceId={session} onBack={() => go({ session: null })} />
          : <SessionsView onOpen={id => go({ session: id })} onRecording={advanced => router.push(advanced ? ADVANCED : RECORDING)} />}
      </div>
      {exporting && <ExportDialog filter={{}} onClose={() => setExporting(false)} />}
    </div>
  );
}
