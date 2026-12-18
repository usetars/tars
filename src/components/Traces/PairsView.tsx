'use client';

import { useCallback, useEffect, useState } from 'react';
import { Button, DialogShell, Dropdown, Input, PanelCaption } from '@/components/ui';
import type { TracePair } from '@/types/electron';
import { Notice, Unread } from '@/components/Resources/bits';
import { clauseOf, reasonOf } from '@/lib/traces-format';
import { StateLine } from './bits';
import { tracesApi, useUnsavedNote } from './hooks';

const HARNESSES = ['codex', 'pi', 'qwen-code', 'opencode'];
const COLS = 'grid grid-cols-[150px_240px_minmax(0,1fr)_90px] gap-3 items-center px-3';

const pairWords = (p: TracePair) => `${p.harness} · ${p.models}`;

/**
 * Settings, Session recording, Advanced, « Allowed models » (frame c3 3.05): the owner's list of coding agent and model
 * pairs. Empty, as it ships, every model is recorded; with pairs, only theirs. The window reads and writes it
 * (traces.pairs, addPair, removePair, importPairs from a file the owner picks); an agent does not. The commercial
 * models switch is the Advanced block's own row.
 */
export function PairsView() {
  const [pairs, setPairs] = useState<TracePair[] | null>(null);
  const [imported, setImported] = useState<string | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [harness, setHarness] = useState('');
  const [models, setModels] = useState('');
  const [note, setNote] = useState('');
  const [refusal, setRefusal] = useState<string | null>(null);
  const [removed, setRemoved] = useState<TracePair | null>(null);
  /** A pair removed and held by main, not written yet: main's words under the removed line until it is. */
  const [unsaved, setUnsaved] = useUnsavedNote();


  const read = useCallback(async () => {
    const api = tracesApi();
    if (!api) return;
    try {
      const view = await api.pairs();
      setPairs(view.pairs);
      setError(null);
    } catch (e) { setError(reasonOf(e)); }
  }, []);
  useEffect(() => { void read(); }, [read]);

  const duplicate = !!pairs?.some(p => p.harness === harness && p.models === models.trim());
  const add = async () => {
    const api = tracesApi();
    if (!api || !harness || !models.trim() || duplicate) return;
    // A call that fails is said on the refusal line, as main's refusal is: never an uncaught rejection (the Audit's I-2).
    let r: Awaited<ReturnType<typeof api.addPair>>;
    try {
      r = await api.addPair({ harness, models: models.trim(), ...(note.trim() ? { note: note.trim() } : {}) });
    } catch (e) {
      setRefusal(reasonOf(e));
      return;
    }
    if (!r.ok) { setRefusal(r.error); return; }
    setPairs(r.pairs);
    setRefusal(null);
    setHarness(''); setModels(''); setNote('');
  };

  const remove = async (pair: TracePair) => {
    const api = tracesApi();
    if (!api) return;
    let r: Awaited<ReturnType<typeof api.removePair>>;
    try {
      r = await api.removePair({ harness: pair.harness, models: pair.models });
    } catch (e) {
      setRefusal(reasonOf(e));
      return;
    }
    if (!r.ok) { setRefusal(r.error); return; }
    setPairs(r.pairs);
    setRemoved(pair);
    // The removal applies at once; when main could not write it yet, its words say so, and the list is read again.
    setUnsaved(r.unsaved ?? null);
    if (r.unsaved) void read();
  };

  const undo = async () => {
    const api = tracesApi();
    if (!api || !removed) return;
    let r: Awaited<ReturnType<typeof api.addPair>>;
    try {
      r = await api.addPair(removed);
    } catch (e) {
      setRefusal(reasonOf(e));
      return;
    }
    if (!r.ok) { setRefusal(r.error); return; }
    setPairs(r.pairs);
    setRemoved(null);
  };

  const importFile = async () => {
    const api = tracesApi();
    if (!api) return;
    let r: Awaited<ReturnType<typeof api.importPairs>>;
    try {
      r = await api.importPairs();
    } catch (e) {
      setImportError(reasonOf(e));
      return;
    }
    if (!r.ok) { if (!r.cancelled) setImportError(r.error); return; }
    setPairs(r.pairs);
    setRefusal(null);
    setImported(r.added === 0 ? 'Every pair of the file was already on your list.' : `${r.added} pair${r.added === 1 ? '' : 's'} added from the file. Nothing was removed.`);
  };

  if (error) return <Unread text="could not read the list:" detail={error} onRetry={() => { void read(); }} />;

  return (
    <div className="flex flex-col gap-2.5 flex-1 min-h-0 overflow-y-auto">
      {imported && <Notice tone="running" actions={<Button size="sm" variant="ghost" className="font-mono" onClick={() => setImported(null)}>close</Button>}>{imported}</Notice>}

      {removed && (
        <Notice tone="waiting" actions={<Button size="sm" className="font-mono" onClick={() => { void undo(); }}>undo</Button>}>
          {`${pairWords(removed)} removed: ${pairs && pairs.length > 0 ? 'its agents record nothing from their next session' : 'the list is empty, so every model is recorded from the next session'}. Its recorded sessions stay in Traces.`}
          {unsaved && <div data-pairs-unsaved className="mt-1.5"><StateLine wrap word={unsaved} tone="waiting" /></div>}
        </Notice>
      )}

      <section role="region" aria-label="Allowed models" className="border border-border bg-card">
        <div className="flex items-start gap-3 px-3.5 pt-3 pb-2">
          <div className="min-w-0 flex-1 space-y-1">
            <PanelCaption>ALLOWED MODELS</PanelCaption>
            <p className="font-mono text-[10.5px] text-muted-foreground">models is a glob: * is any model, qwen3-* every id that starts with qwen3-.</p>
          </div>
          <Button size="sm" onClick={() => { void importFile(); }}>Import from a file</Button>
        </div>

        <div className={`${COLS} h-[30px] border-y border-border font-mono text-[10px] text-muted-foreground`}>
          <span>CODING AGENT</span><span>MODELS</span><span>NOTE</span><span />
        </div>
        {pairs === null ? (
          <p className="px-3 py-2.5 font-mono text-[10.5px] text-muted-foreground">reading the list</p>
        ) : pairs.length === 0 ? (
          <div className="px-3 py-3 border-b border-border">
            <StateLine word="none: every model is recorded" tone="idle" />
          </div>
        ) : pairs.map((p, i) => (
          <div key={`${p.harness}-${p.models}-${i}`} data-trace-pair={pairWords(p)} className={`${COLS} h-9 border-b border-border`}>
            <span className="font-mono text-[11.5px] text-foreground truncate">{p.harness}</span>
            <span className="font-mono text-[11.5px] text-text-secondary truncate">{p.models}</span>
            <span className="text-[11.5px] text-muted-foreground truncate">{p.note ?? ''}</span>
            <span className="flex justify-end"><Button size="sm" variant="ghost" className="font-mono" onClick={() => { void remove(p); }}>remove</Button></span>
          </div>
        ))}

        <div className="flex items-center gap-2 px-3 py-2.5">
          <Dropdown size="sm" mono="trigger" ariaLabel="Harness" placeholder="coding agent" className="w-[150px]" value={harness}
            options={HARNESSES.map(h => ({ value: h, label: h }))} onChange={h => { setHarness(h); setRefusal(null); }} />
          <Input aria-label="Models" mono compact className="w-[240px]" width="full" placeholder="models: * or a glob, qwen3-*" value={models} error={!!refusal}
            onChange={e => { setModels(e.target.value); setRefusal(null); }} />
          <Input aria-label="Note" compact placeholder="a note, optional" value={note} onChange={e => setNote(e.target.value)} />
          <Button size="sm" className="font-mono shrink-0" disabled={!harness || !models.trim() || duplicate} onClick={() => { void add(); }}>add the pair</Button>
        </div>
        {(refusal || duplicate) && (
          <p className={`px-3 pb-2.5 font-mono text-[10.5px] ${refusal ? 'text-status-error' : 'text-status-waiting'}`}>
            {refusal ?? `${harness} · ${models.trim()} is already on the list.`}
          </p>
        )}
        <div className="px-3 py-2 border-t border-border font-mono text-[10.5px] text-muted-foreground">
          {pairs ? `${pairs.length} pair${pairs.length === 1 ? '' : 's'}` : ''}
        </div>
      </section>

      {importError && (
        <DialogShell onClose={() => setImportError(null)} width={620} title="The file was not imported"
          subtitle={`${clauseOf(importError)}. Nothing was imported; your list is unchanged.`}
          footerRight={<Button onClick={() => setImportError(null)}>Close</Button>} />
      )}
    </div>
  );
}
