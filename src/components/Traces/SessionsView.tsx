'use client';

import { useEffect, useMemo, useState } from 'react';
import { Settings } from 'lucide-react';
import { Button, DialogShell, Dropdown, SegmentedControl } from '@/components/ui';
import type { DropdownOption, SegmentedOption } from '@/components/ui';
import type { HarnessId, TraceFilter, TraceSessionSummary, TraceSettingsView } from '@/types/electron';
import { bytes } from '@/components/Resources/format';
import { Notice, Unread } from '@/components/Resources/bits';
import { fmtTokens } from '@/lib/usage-format';
import { BACK_OFFICE_COPY_MANY, BACK_OFFICE_COPY_ONE, dayClockOf, marksOf, outcomeOf, projectNameOf, reasonOf, sizeOf } from '@/lib/traces-format';
import { useEndpoints } from '@/hooks/useEndpoints';
import { useElectronAgents } from '@/hooks/useElectron';
import { StateLine } from './bits';
import { tracesApi, useRecordingStopped, useTraceSessions, useTraceStats } from './hooks';
import { ExportDialog } from './ExportDialog';

type Range = '24h' | '7d' | '30d' | 'all';
const RANGES: readonly SegmentedOption<Range>[] = [
  { value: '24h', label: '24 h' },
  { value: '7d', label: '7 days' },
  { value: '30d', label: '30 days' },
  { value: 'all', label: 'all' },
];
const RANGE_MS: Record<Range, number | undefined> = { '24h': 864e5, '7d': 7 * 864e5, '30d': 30 * 864e5, all: undefined };
const HARNESSES: HarnessId[] = ['codex', 'pi', 'qwen-code', 'opencode', 'kilo'];
const ALL = '';

/** The table's columns, as the frame sets them; the outcome takes what is left. */
const COLS = 'grid grid-cols-[92px_70px_112px_206px_44px_62px_58px_60px_minmax(0,1fr)_110px] gap-3 items-center px-3';

/** How a filter's date range reads in the delete dialog. */
const rangeWords: Record<Range, string> = { '24h': 'the last 24 hours', '7d': 'the last 7 days', '30d': 'the last 30 days', all: 'all dates' };

/**
 * Traces · sessions (frames c3 3.11 and 3.12): whether recording is on and shared, the filters, and the sessions newest
 * first, 50 at a time. Empty, it says why in one line and leads to Settings, General, where its switches are; at the cap, it says new
 * requests keep their timings but not their messages. Stopped for the disk's free space, it says so in place of
 * « recording on ».
 */
export function SessionsView({ onOpen, onRecording }: { onOpen: (traceId: string) => void; onRecording: () => void }) {
  const [project, setProject] = useState(ALL);
  const [harness, setHarness] = useState(ALL);
  const [model, setModel] = useState(ALL);
  const [endpointId, setEndpointId] = useState(ALL);
  const [range, setRange] = useState<Range>('7d');
  // Fixed at the moment the range is chosen, so the filter does not change on every render.
  const [from, setFrom] = useState<number | undefined>(() => Date.now() - 7 * 864e5);
  const chooseRange = (r: Range) => { setRange(r); setFrom(RANGE_MS[r] === undefined ? undefined : Date.now() - RANGE_MS[r]!); };

  const filter: TraceFilter = useMemo(() => ({
    project: project || undefined,
    harness: harness || undefined,
    model: model || undefined,
    endpointId: endpointId || undefined,
    from,
  }), [project, harness, model, endpointId, from]);

  const { stats, error: statsError, read: readStats } = useTraceStats();
  const { sessions, total, hasMore, more, error, reload } = useTraceSessions(filter);
  const { endpoints } = useEndpoints();
  // Whether sessions are recorded and shared, for the line over the list and the empty page (Settings, General).
  const [recording, setRecording] = useState<TraceSettingsView | null>(null);
  /** The address recordings are shared with, while sharing is on: named as it is set, never as Tars when it is not. */
  const [shared, setShared] = useState<string | null>(null);
  useEffect(() => {
    const read = () => {
      void tracesApi()?.settings().then(setRecording).catch(() => undefined);
      void Promise.all([tracesApi()?.settings(), tracesApi()?.uploadState()])
        .then(([s, u]) => setShared(u?.consentAt && s?.uploadUrl ? s.uploadUrl.replace(/^https?:\/\//, '').replace(/\/+$/, '') : null))
        .catch(() => undefined);
    };
    read();
    return tracesApi()?.onChanged(read);
  }, []);
  const stopSentence = useRecordingStopped();
  const stopped = recording?.record === true ? stopSentence : null;
  const { agents } = useElectronAgents();
  const [selected, setSelected] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<{ traceIds?: string[]; label: string; body: string } | null>(null);
  /** A removal main refused: said in its dialog, above its answers; the dialog's button tries again. */
  const [removeError, setRemoveError] = useState<string | null>(null);
  const closeDelete = () => { setDeleting(null); setRemoveError(null); };
  const [done, setDone] = useState<string | null>(null);
  const [exporting, setExporting] = useState<{ one?: TraceSessionSummary } | null>(null);

  const projects = useMemo(() => [...new Set((sessions ?? []).map(s => s.projectPath))].sort(), [sessions]);
  const models = useMemo(() => [...new Set((sessions ?? []).map(s => s.model))].sort(), [sessions]);
  const option = (label: string, values: string[], word: (v: string) => string = v => v): DropdownOption[] =>
    [{ value: ALL, label }, ...values.map(v => ({ value: v, label: word(v) }))];

  const remove = async () => {
    const api = tracesApi();
    if (!api || !deleting) return;
    let r: Awaited<ReturnType<typeof api.remove>>;
    try {
      r = await api.remove(deleting.traceIds ? { traceIds: deleting.traceIds } : { filter });
    } catch (e) {
      // Main's refusal (a full disk) reaches the window as a rejected call: said in the dialog, which stays, never an
      // unhandled rejection.
      console.warn('[traces] deleting sessions failed:', e);
      setRemoveError(reasonOf(e));
      return;
    }
    closeDelete();
    setDone(`${r.deleted} session${r.deleted === 1 ? '' : 's'} deleted · ${sizeOf(r.bytesFreed)} freed`);
    void reload();
    void readStats();
  };

  if (statsError && error) {
    return <Unread text="could not read the traces:" detail={error} onRetry={() => { void reload(); void readStats(); }} />;
  }

  if (stats && stats.sessions === 0) {
    const onServers = agents.filter(a => !!a.endpointId).length;
    const line = !recording ? 'reading'
      : !recording.record ? 'recording off'
        : onServers === 0 ? `recording on · 0 of ${agents.length} agents use your own model servers`
          : 'recording on · nothing recorded yet';
    return (
      <section data-traces-empty className="border border-border bg-card px-[18px] py-[22px] space-y-1.5">
        <h2 className="font-serif text-lg leading-tight text-foreground">No sessions yet</h2>
        <p data-traces-empty-line className="font-mono text-[11px] text-muted-foreground">
          {stopped ? <StateLine wrap word={stopped} tone="waiting" /> : line}
        </p>
        <div className="pt-2">
          <Button variant="primary" onClick={onRecording}><Settings className="w-3.5 h-3.5" />General</Button>
        </div>
      </section>
    );
  }

  const loaded = sessions?.length ?? 0;
  const shown = total?.sessions ?? loaded;
  const deleteBody = (n: number) => {
    const where = [project ? projectNameOf(project) : 'every project', rangeWords[range]].join(', ');
    return `Every session the filters show: ${where}, ${n} in all. The reader can no longer read them. ${BACK_OFFICE_COPY_MANY} This cannot be undone.`;
  };

  return (
    <div className="flex flex-col gap-2.5 flex-1 min-h-0">
      {recording && (
        <div data-traces-recording className="flex items-center gap-2 shrink-0">
          {stopped ? <StateLine wrap word={stopped} tone="waiting" />
            : <StateLine word={`recording ${recording.record ? 'on' : 'off'} · ${shared ? `shared with ${shared}` : 'not shared'}`} tone={recording.record ? 'running' : 'idle'} />}
        </div>
      )}

      {stats?.bodiesDropped && (
        <Notice tone="waiting">
          {`At the cap: ${bytes(stats.capBytes)}. The oldest sessions go at the next sweep. Until then, new requests keep their timings and tokens but not their messages.`}
        </Notice>
      )}

      {done && <Notice tone="running" actions={<Button size="sm" variant="ghost" className="font-mono" onClick={() => setDone(null)}>close</Button>}>{done}</Notice>}

      <div className="flex items-center gap-2 shrink-0">
        <Dropdown size="sm" mono="trigger" ariaLabel="Project" className="w-[136px]" value={project} options={option('All projects', projects, projectNameOf)} onChange={setProject} />
        <Dropdown size="sm" mono="trigger" ariaLabel="Harness" className="w-[136px]" value={harness} options={option('All coding agents', HARNESSES)} onChange={setHarness} />
        <Dropdown size="sm" mono="trigger" ariaLabel="Model" className="w-[160px]" value={model} options={option('All models', models)} onChange={setModel} />
        <Dropdown size="sm" mono="trigger" ariaLabel="Endpoint" className="w-[150px]" value={endpointId} options={[{ value: ALL, label: 'All model servers' }, ...(endpoints ?? []).map(e => ({ value: e.id, label: e.name }))]} onChange={setEndpointId} />
        <SegmentedControl ariaLabel="Started" options={RANGES} value={range} onChange={chooseRange} />
        <span className="flex-1" />
        {total && <span className="font-mono text-[10.5px] text-muted-foreground">{`${total.sessions} session${total.sessions === 1 ? '' : 's'} · ${sizeOf(total.bytes)}`}</span>}
        <Button size="sm" variant="danger" className="font-mono" disabled={shown === 0} onClick={() => setDeleting({ label: `Delete ${shown} session${shown === 1 ? '' : 's'}`, body: deleteBody(shown) })}>
          delete what these show
        </Button>
      </div>

      {error && <Unread text="could not read the traces:" detail={error} onRetry={() => { void reload(); }} />}

      <section role="region" aria-label="Sessions" className="border border-border bg-card flex flex-col min-h-0 flex-1">
        <div className={`${COLS} h-[30px] border-b border-border shrink-0 font-mono text-[10px] text-muted-foreground`}>
          <span>STARTED</span><span>PROJECT</span><span>AGENT</span><span>HARNESS · MODEL</span><span>TURNS</span><span>REQUESTS</span><span>TOKENS</span><span>SIZE</span><span>OUTCOME</span><span />
        </div>
        <div className="flex-1 min-h-0 overflow-y-auto">
          {sessions === null ? (
            [0, 1, 2, 3].map(i => (
              <div key={i} data-skeleton className={`${COLS} h-[34px] border-b border-border`}>
                {[80, 56, 96, 180, 30, 40, 44].map((w, j) => <span key={j} className="block h-2 bg-secondary" style={{ width: w }} />)}
              </div>
            ))
          ) : sessions.length === 0 ? (
            <p className="px-3.5 py-3 text-[11.5px] text-text-secondary">No session matches these filters.</p>
          ) : sessions.map(s => {
            const out = outcomeOf(s.finalStatus);
            const marks = marksOf(s);
            const isSel = selected === s.traceId;
            return (
              <div
                key={s.traceId}
                data-trace-session={s.traceId}
                role="button"
                tabIndex={0}
                onClick={() => setSelected(s.traceId)}
                onDoubleClick={() => onOpen(s.traceId)}
                onKeyDown={e => { if (e.key === 'Enter') onOpen(s.traceId); }}
                className={`${COLS} group h-[34px] border-b border-border font-mono text-[11px] text-text-secondary cursor-pointer ${isSel ? 'bg-secondary' : 'hover:bg-secondary'}`}
              >
                <span className="truncate">{dayClockOf(s.startedAt)}</span>
                <span className="truncate">{projectNameOf(s.projectPath)}</span>
                <span className="truncate text-foreground">{s.agentName ?? s.agentId}</span>
                <span className="truncate">{`${s.harness} · ${s.model}`}</span>
                <span>{s.turnCount}</span>
                <span>{s.requestCount}</span>
                <span>{fmtTokens(s.tokensIn + s.tokensOut)}</span>
                <span>{sizeOf(s.bytes)}</span>
                <span className="flex items-center gap-2 min-w-0">
                  <StateLine word={out.word} tone={out.tone} />
                  {marks && <span className="truncate text-[10.5px] text-muted-foreground">{marks}</span>}
                </span>
                <span className={`flex items-center justify-end gap-1 ${isSel ? '' : 'invisible group-hover:visible group-focus-within:visible'}`}>
                  <Button size="sm" variant="ghost" className="font-mono" onClick={e => { e.stopPropagation(); onOpen(s.traceId); }}>open</Button>
                  <Button size="sm" variant="ghost" className="font-mono" onClick={e => { e.stopPropagation(); setExporting({ one: s }); }}>export</Button>
                  <Button size="sm" variant="ghost" className="font-mono" onClick={e => {
                    e.stopPropagation();
                    setDeleting({ traceIds: [s.traceId], label: 'Delete', body: `${s.agentName ?? s.agentId}, ${dayClockOf(s.startedAt)}: ${s.turnCount} turns, ${s.requestCount} requests, ${sizeOf(s.bytes)}. The reader can no longer read it. ${BACK_OFFICE_COPY_ONE} This cannot be undone.` });
                  }}>delete</Button>
                </span>
              </div>
            );
          })}
        </div>
        <div className="flex items-center px-3 py-2 border-t border-border shrink-0">
          <span className="font-mono text-[10.5px] text-muted-foreground">newest first, 50 at a time</span>
          <span className="flex-1" />
          {hasMore && <Button size="sm" className="font-mono" onClick={() => { void more(); }}>more</Button>}
        </div>
      </section>

      {deleting && (
        <DialogShell
          onClose={closeDelete}
          width={560}
          title={deleting.traceIds ? 'Delete this session?' : `Delete ${shown} session${shown === 1 ? '' : 's'}?`}
          subtitle={deleting.body}
          footerRight={<>
            <Button onClick={closeDelete}>Cancel</Button>
            <Button variant="danger" onClick={() => { void remove(); }}>{deleting.label}</Button>
          </>}
        >
          {removeError && <div data-remove-refused><StateLine word={`not deleted: ${removeError}. ${deleting.label} tries again.`} tone="error" /></div>}
        </DialogShell>
      )}

      {exporting && (
        <ExportDialog
          filter={exporting.one ? { ...filter } : filter}
          oneSession={exporting.one}
          filteredCount={shown}
          onClose={() => setExporting(null)}
        />
      )}
    </div>
  );
}
