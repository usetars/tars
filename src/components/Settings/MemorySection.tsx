'use client';

import { useCallback, useEffect, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { FolderOpen } from 'lucide-react';
import { Button, DialogShell, Input, PasswordInput } from '@/components/ui';
import { secretIsSet } from '@/lib/secret-settings';
import type { MemorySourceStatus } from '@/types/electron';
import { SettingsRow } from './SettingsRow';
import { Toggle } from '@/components/ui/Toggle';
import type { AppSettings } from './types';

interface MemorySectionProps {
  appSettings: AppSettings;
  onSaveAppSettings: (updates: Partial<AppSettings>) => void | Promise<void>;
  /** What secrets.set answered (useSettings' setSecretState). */
  onSecretChanged: (field: string, set: boolean) => void;
}

type SourceId = 'gbrain' | 'obsidian' | 'honcho';
type Tone = 'ok' | 'warn' | 'error';
const HONCHO_DEFAULT_URL = 'https://mcp.honcho.dev';
const REFUSED = /\b(401|403)\b|unauthori[sz]ed|forbidden/i;
const MARK: Record<Tone, string> = { ok: 'bg-success', warn: 'bg-warning', error: 'bg-danger' };
const WORD: Record<Tone, string> = { ok: 'text-success', warn: 'text-warning', error: 'text-danger' };

/** Enter leaves the field, which is what writes it. */
const blurOnEnter = (e: KeyboardEvent<HTMLInputElement>) => { if (e.key === 'Enter') e.currentTarget.blur(); };

/** A row of one source's own settings, under its head row. */
const SubRow = (props: Parameters<typeof SettingsRow>[0]) => <SettingsRow {...props} className="pl-[34px]" />;

/**
 * Settings, Memory (frames 7.05 to 7.11 of design/settings-1812/c7-workspace.pen).
 *
 * The three sources an agent can be handed besides its files, in one card, all or nothing: each a head row with
 * one switch, its own rows shown while it is on. What the probe read (memoryHub.sources, the one the Brain page
 * runs) is a mark beside the name; a step to take or a failure is also a short word at the right of the row, never
 * in a tooltip alone. Nothing is written under a row but the consents of 2.1.0. A field is written when it is left, or on Enter; a key by its own Save, through secrets.set.
 */
export const MemorySection = ({ appSettings, onSaveAppSettings, onSecretChanged }: MemorySectionProps) => {
  const [probes, setProbes] = useState<MemorySourceStatus[]>([]);
  const [checking, setChecking] = useState(false);
  // Obsidian has no switch of its own in the settings: on is a folder, or the switch just turned on to choose one.
  const [obsidianOpened, setObsidianOpened] = useState(false);

  const gbrainUrl = appSettings.memoryGbrainMcpUrl?.trim() || '';
  const folder = appSettings.obsidianVaultPaths?.[0] ?? '';
  const honchoKey = secretIsSet(appSettings, 'memoryHonchoApiKey');
  const gbrainToken = secretIsSet(appSettings, 'memoryGbrainAuthToken');
  const workspace = appSettings.memoryHonchoWorkspaceId?.trim() || '';
  // An address of the user's own (a Honcho of their own, set before its field went): its host shows in Honcho's row,
  // since the key and the memory go there.
  const honchoUrl = appSettings.memoryHonchoMcpUrl?.trim() || HONCHO_DEFAULT_URL;
  const honchoHost = honchoUrl === HONCHO_DEFAULT_URL ? null : (() => { try { return new URL(honchoUrl).host; } catch { return honchoUrl; } })();

  const on: Record<SourceId, boolean> = {
    gbrain: !!appSettings.memoryGbrainEnabled,
    obsidian: !!folder || obsidianOpened,
    honcho: !!appSettings.memoryHonchoEnabled,
  };

  const check = useCallback(async () => {
    if (!window.electronAPI?.memoryHub) return;
    setChecking(true);
    try {
      const res = await window.electronAPI.memoryHub.sources();
      setProbes(res?.sources ?? []);
    } finally {
      setChecking(false);
    }
  }, []);
  useEffect(() => { void check(); }, [check]);

  const save = async (updates: Partial<AppSettings>) => { await onSaveAppSettings(updates); void check(); };

  /**
   * The mark beside a source's name, the short word at the right of its row when it asks for a step or failed (read
   * without hovering), and the words of its tooltip. None while it is off, and the mark alone once it is connected.
   */
  const stateOf = (id: SourceId): { tone: Tone; word?: string; tip: string } | null => {
    if (!on[id]) return null;
    if (id === 'gbrain' && !gbrainUrl) return { tone: 'warn', word: 'No address', tip: 'gbrain needs an address' };
    if (id === 'obsidian' && !folder) return { tone: 'warn', word: 'No folder', tip: 'Obsidian needs a folder' };
    if (id === 'honcho' && !honchoKey) return { tone: 'warn', word: 'No key', tip: 'Honcho needs a key' };
    if (id === 'honcho' && !workspace) return { tone: 'warn', word: 'No workspace', tip: 'Honcho needs a workspace' };
    if (checking) return null;
    const p = probes.find(x => x.id === id);
    if (!p) return null;
    const name = id === 'gbrain' ? 'gbrain' : id === 'honcho' ? 'Honcho' : 'Obsidian';
    if (id === 'obsidian') return p.reachable ? { tone: 'ok', tip: p.detail } : { tone: 'warn', word: 'No notes', tip: `No notes found in ${folder}` };
    if (p.reachable) return { tone: 'ok', tip: `${name} is connected` };
    if (REFUSED.test(p.detail)) return { tone: 'error', word: id === 'gbrain' ? 'Token refused' : 'Key refused', tip: `${name} refused the ${id === 'gbrain' ? 'token' : 'key'}` };
    return { tone: 'error', word: 'Not reached', tip: `${name} cannot be reached: ${p.detail}` };
  };

  const turn = (id: SourceId) => {
    if (id === 'gbrain') void save({ memoryGbrainEnabled: !on.gbrain });
    // Honcho is used only with an address, and there is no field for it: the one stored, else Honcho's own.
    if (id === 'honcho') void save(on.honcho
      ? { memoryHonchoEnabled: false }
      : { memoryHonchoEnabled: true, memoryHonchoMcpUrl: honchoUrl });
    if (id === 'obsidian') {
      if (on.obsidian) { setObsidianOpened(false); if (folder) void save({ obsidianVaultPaths: [] }); }
      else setObsidianOpened(true);
    }
  };

  const head = (id: SourceId, name: string) => {
    const state = stateOf(id);
    return (
      <SettingsRow
        label={
          <span data-memory-source={id} className="inline-flex items-center gap-2 text-[13px] font-semibold">
            {name}
            {state && <span data-memory-mark={state.tone} title={state.tip} aria-label={state.tip} className={`h-[7px] w-[7px] shrink-0 ${MARK[state.tone]}`} />}
          </span>
        }
        control={
          <div className="flex items-center gap-3">
            {id === 'honcho' && on.honcho && honchoHost && <span data-memory-host className="font-mono text-[11px] whitespace-nowrap text-muted-foreground" title={honchoUrl}>{honchoHost}</span>}
            {state?.word && <span data-memory-state={id} title={state.tip} className={`font-mono text-[11px] whitespace-nowrap ${WORD[state.tone]}`}>{state.word}</span>}
            <Toggle enabled={on[id]} label={`${name} on`} onChange={() => turn(id)} />
          </div>
        }
      />
    );
  };

  const chooseFolder = async () => {
    const picked = await window.electronAPI?.dialog?.openFolder();
    if (picked) void save({ obsidianVaultPaths: [picked] });
  };

  return (
    <>
      {head('gbrain', 'gbrain')}
      {on.gbrain && (
        <>
          <SubRow label="Address" wide control={
            <TextField key={`g-${gbrainUrl}`} value={gbrainUrl} placeholder="https://brain.example.com/mcp" label="gbrain address" onCommit={v => void save({ memoryGbrainMcpUrl: v })} />
          } />
          <KeyRow field="memoryGbrainAuthToken" label="Token" set={gbrainToken} source="gbrain" onChanged={(f, s) => { onSecretChanged(f, s); void check(); }} />
        </>
      )}

      {head('obsidian', 'Obsidian')}
      {on.obsidian && (
        <SubRow label="Folder" wide control={
          <div className="flex w-full items-center gap-2">
            <TextField key={`o-${folder}`} value={folder} placeholder="~/Notes" label="Obsidian folder" onCommit={v => void save({ obsidianVaultPaths: v ? [v] : [] })} />
            <Button size="sm" onClick={() => void chooseFolder()}><FolderOpen className="mr-1.5 h-3.5 w-3.5" />Browse</Button>
          </div>
        } />
      )}

      {head('honcho', 'Honcho')}
      {on.honcho && (
        <>
          <KeyRow field="memoryHonchoApiKey" label="Key" set={honchoKey} source="Honcho" onChanged={(f, s) => { onSecretChanged(f, s); void check(); }} />
          <SubRow
            label="Workspace"
            wide
            control={<TextField key={`w-${workspace}`} value={workspace} placeholder="Workspace ID" label="Honcho workspace" error={!workspace} onCommit={v => void save({ memoryHonchoWorkspaceId: v })} />}
          />
        </>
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

  // Where the secret goes, in 2.1.0's own words (consents are kept word for word): the one line under a row.
  const goes = field === 'memoryHonchoApiKey' ? 'Sent to Honcho\'s MCP server.' : 'Sent as a bearer token to gbrain\'s MCP server.';
  const description = <span className="font-mono">{goes}</span>;

  return (
    <>
      <SubRow
        label={label}
        description={description}
        wide
        control={<div className="flex w-full items-center justify-end gap-2">
        {error && <span data-settings-error title={error} className="shrink-0 font-mono text-[11px] whitespace-nowrap text-danger">Not saved</span>}
        {set && !replacing ? (
          <div className="flex items-center gap-2">
            <Button size="sm" onClick={() => setReplacing(true)}>Replace</Button>
            <Button size="sm" onClick={() => setConfirming(true)}>Remove</Button>
          </div>
        ) : (
          <form className="flex min-w-0 flex-1 items-center gap-2" onSubmit={e => { e.preventDefault(); if (draft.trim() && !busy) void write(draft.trim()); }}>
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
            >{error && <p className="font-mono text-[11px] text-danger">{`Not removed: ${error}`}</p>}</DialogShell>
          )}
    </div>}
      />
    </>
  );
}
