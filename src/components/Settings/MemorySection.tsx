'use client';

import { useCallback, useEffect, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { Activity, ChevronDown, ChevronRight, FolderOpen, RefreshCw } from 'lucide-react';
import { Button, DialogShell, Input, MetaChip, PasswordInput } from '@/components/ui';
import { secretIsSet } from '@/lib/secret-settings';
import type { MemorySourceStatus } from '@/types/electron';
import { SettingsRow } from './SettingsRow';
import { Toggle } from './Toggle';
import { OverseerAutonomy } from './OverseerAutonomy';
import type { AppSettings } from './types';

interface MemorySectionProps {
  appSettings: AppSettings;
  onSaveAppSettings: (updates: Partial<AppSettings>) => void | Promise<void>;
  /** What secrets.set answered (useSettings' setSecretState). */
  onSecretChanged: (field: string, set: boolean) => void;
}

type SourceId = 'gbrain' | 'obsidian' | 'honcho';
type Tone = 'ok' | 'warn' | 'error' | 'idle';
const HONCHO_DEFAULT_URL = 'https://mcp.honcho.dev';
const REFUSED = /\b(401|403)\b|unauthori[sz]ed|forbidden/i;
const TONE: Record<Tone, string> = { ok: 'text-success', warn: 'text-warning', error: 'text-danger', idle: 'text-muted-foreground' };

const hhmm = (d: Date) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;

/** Enter leaves the field, which is what writes it. */
const blurOnEnter = (e: KeyboardEvent<HTMLInputElement>) => { if (e.key === 'Enter') e.currentTarget.blur(); };

/** A row of one source's own settings, under its head row. */
const SubRow = (props: Parameters<typeof SettingsRow>[0]) => <SettingsRow {...props} className="pl-[34px]" />;

/**
 * Settings, Memory (frames 7.05 to 7.11 of design/settings-1812/c7-workspace.pen).
 *
 * The three sources an agent can be handed besides its files, in one card: each
 * a head row with its state read for real (memoryHub.sources, the probe the
 * Brain page runs), Check and its switch, then its own rows. A source not set up
 * is its head row alone, with Set up. A field is written when it is left, or on
 * Enter; a key by its own Save, through secrets.set; nothing waits for a page Save.
 */
export const MemorySection = ({ appSettings, onSaveAppSettings, onSecretChanged }: MemorySectionProps) => {
  const [probes, setProbes] = useState<MemorySourceStatus[]>([]);
  const [checking, setChecking] = useState(false);
  const [checkedAt, setCheckedAt] = useState<Date | null>(null);
  const [opened, setOpened] = useState<Partial<Record<SourceId, boolean>>>({});
  const [advanced, setAdvanced] = useState(false);

  const gbrainUrl = appSettings.memoryGbrainMcpUrl?.trim() || '';
  const folder = appSettings.obsidianVaultPaths?.[0] ?? '';
  const honchoKey = secretIsSet(appSettings, 'memoryHonchoApiKey');
  const gbrainToken = secretIsSet(appSettings, 'memoryGbrainAuthToken');
  const workspace = appSettings.memoryHonchoWorkspaceId?.trim() || '';
  const honchoUrl = appSettings.memoryHonchoMcpUrl?.trim() || HONCHO_DEFAULT_URL;

  const setUp: Record<SourceId, boolean> = {
    gbrain: !!gbrainUrl || gbrainToken || !!appSettings.memoryGbrainEnabled,
    obsidian: !!folder,
    honcho: honchoKey || !!workspace || !!appSettings.memoryHonchoEnabled,
  };
  const on = { gbrain: !!appSettings.memoryGbrainEnabled && !!gbrainUrl, honcho: !!appSettings.memoryHonchoEnabled };

  const check = useCallback(async () => {
    if (!window.electronAPI?.memoryHub) return;
    setChecking(true);
    try {
      const res = await window.electronAPI.memoryHub.sources();
      setProbes(res?.sources ?? []);
      setCheckedAt(new Date());
    } finally {
      setChecking(false);
    }
  }, []);
  useEffect(() => { void check(); }, [check]);

  const save = async (updates: Partial<AppSettings>) => { await onSaveAppSettings(updates); void check(); };
  const probe = (id: SourceId) => probes.find(p => p.id === id);
  const at = checkedAt ? ` · checked ${hhmm(checkedAt)}` : '';

  /** The words under a source's name, and their colour. */
  const stateOf = (id: SourceId): [string, Tone] => {
    if (!setUp[id] && !opened[id]) return ['not set up', 'idle'];
    if (id !== 'obsidian' && !on[id]) return ['off', 'idle'];
    if (id === 'obsidian' && !folder) return ['no folder yet', 'idle'];
    const p = probe(id);
    if (checking || !p) return ['checking', 'idle'];
    if (id === 'obsidian') return p.reachable ? [p.detail, 'ok'] : [`no notes found in ${folder}`, 'warn'];
    if (p.reachable) { const n = p.tools?.length ?? 0; return [`connected · ${n} tool${n === 1 ? '' : 's'}${at}`, 'ok']; }
    if (REFUSED.test(p.detail)) return [`${id === 'gbrain' ? 'token' : 'key'} refused${at}`, 'error'];
    return [`cannot be reached: ${p.detail}${at}`, 'error'];
  };

  const head = (id: SourceId, name: string, controls: ReactNode, tag?: string) => {
    const [text, tone] = stateOf(id);
    return (
      <SettingsRow
        label={<span data-memory-source={id} className="inline-flex items-center gap-1.5 text-[13px] font-semibold">{name}{tag && <MetaChip>{tag}</MetaChip>}</span>}
        description={<span data-memory-state={id} className={`font-mono ${TONE[tone]}`} title={text}>{text}</span>}
        control={!setUp[id] && !opened[id]
          ? <Button size="sm" onClick={() => setOpened(o => ({ ...o, [id]: true }))}>Set up</Button>
          : <div className="flex items-center gap-3">{controls}</div>}
      />
    );
  };

  const checkButton = (enabled: boolean) => (
    <Button size="sm" onClick={() => void check()} disabled={checking || !enabled}><Activity className="mr-1.5 h-3.5 w-3.5" />Check</Button>
  );
  const switchFor = (id: 'gbrain' | 'honcho', ready: boolean, why: string) => (
    <span title={ready ? undefined : why}>
      <Toggle
        enabled={on[id]}
        disabled={!ready && !on[id]}
        label={`${id === 'gbrain' ? 'gbrain' : 'Honcho'} on`}
        onChange={() => void save(id === 'gbrain' ? { memoryGbrainEnabled: !on.gbrain } : { memoryHonchoEnabled: !on.honcho })}
      />
    </span>
  );

  const chooseFolder = async () => {
    const picked = await window.electronAPI?.dialog?.openFolder();
    if (picked) void save({ obsidianVaultPaths: [picked] });
  };

  const showGbrain = setUp.gbrain || !!opened.gbrain;
  const showObsidian = setUp.obsidian || !!opened.obsidian;
  const showHoncho = setUp.honcho || !!opened.honcho;

  return (
    <>
      {head('gbrain', 'gbrain', <>{checkButton(on.gbrain)}{switchFor('gbrain', !!gbrainUrl, 'Fill in the address first')}</>)}
      {showGbrain && (
        <>
          <SubRow label="Address" wide control={
            <TextField key={`g-${gbrainUrl}`} value={gbrainUrl} placeholder="https://brain.example.com/mcp" label="gbrain address" onCommit={v => void save({ memoryGbrainMcpUrl: v })} />
          } />
          <KeyRow field="memoryGbrainAuthToken" label="Token" set={gbrainToken} source="gbrain" onChanged={(f, s) => { onSecretChanged(f, s); void check(); }} />
        </>
      )}

      {head('obsidian', 'Obsidian', folder ? <Button size="sm" onClick={() => void check()} disabled={checking}><RefreshCw className="mr-1.5 h-3.5 w-3.5" />Read again</Button> : null, 'read only')}
      {showObsidian && (
        <SubRow label="Folder" wide control={
          <div className="flex w-full items-center gap-2">
            <TextField key={`o-${folder}`} value={folder} placeholder="~/Notes" label="Obsidian folder" onCommit={v => void save({ obsidianVaultPaths: v ? [v] : [] })} />
            <Button size="sm" onClick={() => void chooseFolder()}><FolderOpen className="mr-1.5 h-3.5 w-3.5" />Browse</Button>
            {folder && <Button size="sm" onClick={() => void save({ obsidianVaultPaths: [] })}>Remove</Button>}
          </div>
        } />
      )}

      {head('honcho', 'Honcho', <>{checkButton(on.honcho)}{switchFor('honcho', honchoKey && !!workspace, honchoKey ? 'Fill in the workspace first' : 'Save a key first')}</>)}
      {showHoncho && (
        <>
          <KeyRow field="memoryHonchoApiKey" label="Key" set={honchoKey} source="Honcho" onChanged={(f, s) => { onSecretChanged(f, s); void check(); }} />
          <SubRow
            label="Workspace"
            description={honchoKey && !workspace ? <span className="font-mono text-danger">Honcho needs a workspace</span> : undefined}
            wide
            control={<TextField key={`w-${workspace}`} value={workspace} placeholder="Copy it from your Honcho dashboard" label="Honcho workspace" error={honchoKey && !workspace} onCommit={v => void save({ memoryHonchoWorkspaceId: v })} />}
          />
        </>
      )}

      {/* The Chat overseer's two switches stay here until the owner says where they go (question Q1 of c7.html). */}
      <OverseerAutonomy />

      <button
        type="button"
        data-memory-advanced
        aria-expanded={advanced}
        onClick={() => setAdvanced(a => !a)}
        className="flex h-11 w-full items-center gap-2 px-4 text-[12.5px] text-foreground cursor-pointer"
      >
        {advanced ? <ChevronDown className="h-3 w-3 text-muted-foreground" /> : <ChevronRight className="h-3 w-3 text-muted-foreground" />}
        Advanced
        <span className="flex-1" />
        {!advanced && <span className="font-mono text-[10.5px] text-muted-foreground">Honcho address</span>}
      </button>
      {advanced && (
        <SubRow label="Honcho address" wide control={
          <TextField key={`h-${honchoUrl}`} value={honchoUrl} placeholder={HONCHO_DEFAULT_URL} label="Honcho address" onCommit={v => void save({ memoryHonchoMcpUrl: v || HONCHO_DEFAULT_URL })} />
        } />
      )}

    </>
  );
};

/** A field written when it is left or on Enter, and only when it changed. */
function TextField({ value, placeholder, label, error, onCommit }: {
  value: string; placeholder: string; label: string; error?: boolean; onCommit: (value: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  return (
    <Input
      mono
      compact
      aria-label={label}
      value={draft}
      error={error}
      placeholder={placeholder}
      onChange={e => setDraft(e.target.value)}
      onKeyDown={blurOnEnter}
      onBlur={() => { const v = draft.trim(); if (v !== value) onCommit(v); }}
    />
  );
}

/**
 * A source's key or token: whether one is saved, never its value. Save hands
 * what was pasted to secrets.set and forgets it; Replace opens an empty field;
 * Remove asks first, in a dialog (frame 7.10).
 */
function KeyRow({ field, label, set, source, onChanged }: {
  field: 'memoryGbrainAuthToken' | 'memoryHonchoApiKey';
  label: 'Token' | 'Key';
  set: boolean;
  source: string;
  onChanged: (field: string, set: boolean) => void;
}) {
  const noun = label.toLowerCase();
  const [draft, setDraft] = useState('');
  const [replacing, setReplacing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const write = async (value: string | null) => {
    if (!window.electronAPI?.secrets) return;
    setBusy(true);
    setError(null);
    try {
      const result = await window.electronAPI.secrets.set(field, value);
      if (!result?.success) { setError(result?.error || 'Tars could not save it'); return; }
      setDraft('');
      setReplacing(false);
      setConfirming(false);
      onChanged(field, result.set ?? value !== null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  // Where the secret goes is said in words, never only in a tooltip: it is what leaves this computer.
  const goes = `sent only to ${source}`;
  const description = error
    ? <span className="font-mono text-danger">not saved: {error}</span>
    : set && !replacing
      ? <span className="font-mono"><span className="text-success">{`a ${noun} is saved`}</span> · {goes}</span>
      : <span className="font-mono">{goes}</span>;

  return (
    <>
      <SubRow
        label={label}
        description={description}
        wide
        control={<>{set && !replacing ? (
          <div className="flex items-center gap-2">
            <Button size="sm" onClick={() => setReplacing(true)}>Replace</Button>
            <Button size="sm" onClick={() => setConfirming(true)}>Remove</Button>
          </div>
        ) : (
          <form className="flex w-full items-center gap-2" onSubmit={e => { e.preventDefault(); if (draft.trim() && !busy) void write(draft.trim()); }}>
            <PasswordInput className="min-w-0 flex-1" aria-label={`${source} ${noun}`} value={draft} autoComplete="off" onChange={e => setDraft(e.target.value)} placeholder={`Paste a ${noun}`} />
            <Button type="submit" size="md" disabled={busy || !draft.trim()}>Save</Button>
            {replacing && <Button type="button" size="md" onClick={() => { setReplacing(false); setDraft(''); setError(null); }}>Cancel</Button>}
          </form>
        )}
      {confirming && (
            <DialogShell
              width={620}
              onClose={() => setConfirming(false)}
              title={`Remove the ${source} ${noun}?`}
              footerRight={<>
                <Button onClick={() => setConfirming(false)}>Cancel</Button>
                <Button variant="danger" disabled={busy} onClick={() => void write(null)}>Remove</Button>
              </>}
            >
              <p className="font-mono text-[11px] text-text-secondary">{source} is called without a {noun} from the next agent on</p>
            </DialogShell>
          )}
    </>}
      />
    </>
  );
}
