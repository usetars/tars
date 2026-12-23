'use client';

import { useCallback, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { Settings } from 'lucide-react';
import { Button, PageHeader } from '@/components/ui';
import { sizeOf } from '@/lib/traces-format';
import { SessionsView } from './SessionsView';
import { SessionView } from './SessionView';
import { ExportDialog } from './ExportDialog';
import { useTraceStats } from './hooks';
import { useStore } from '@/store';

/** Settings, General, its block « Session recording » (id session-recording, the owner's Q5 and Q6 of 18 December). */
const RECORDING = '/settings?section=session-recording';

/**
 * Traces: the sessions Tars recorded, kept on this computer (frames c3 3.11 and 3.12,
 * design/settings-1812/c3-permissions-traces.pen). No tabs and no settings any more: recording and sharing are two
 * switches in Settings, General, and the rest keeps Tars's defaults. A session opens in ?session=.
 */
export function TracesPage() {
  const params = useSearchParams();
  const router = useRouter();
  const session = params.get('session');
  const [exporting, setExporting] = useState(false);
  const { stats } = useTraceStats();
  const requestMore = useStore(s => s.requestMore);
  // Settings may be the page under this one's card: the card goes, whatever page it is above.
  const toRecording = () => { requestMore(null); router.push(RECORDING); };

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
          <Button onClick={toRecording}><Settings className="w-3.5 h-3.5" />General</Button>
          <Button disabled={!stats || stats.sessions === 0} onClick={() => setExporting(true)}>Export</Button>
        </>}
      />
      <div className="flex flex-col flex-1 min-h-0">
        {session
          ? <SessionView traceId={session} onBack={() => go({ session: null })} />
          : <SessionsView onOpen={id => go({ session: id })} onRecording={toRecording} />}
      </div>
      {exporting && <ExportDialog filter={{}} onClose={() => setExporting(false)} />}
    </div>
  );
}
