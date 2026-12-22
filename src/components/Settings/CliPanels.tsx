'use client';

import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { Button, Dropdown, PasswordInput, StatusSquare } from '@/components/ui';
import type { CliKeyState } from '@/types/electron';
import type { CliDef } from '@/lib/clis';
import { useShownClis } from '@/hooks/useShownClis';
import { tildePath } from '@/lib/display-path';
import { SettingsRow } from './SettingsRow';

/** Each CLI as the one detection found it (useCliDetection): its path, the version that binary gave, or still checking. */
export type CliVersions = Record<string, { path: string | null; version: string | null; loading: boolean }>;

/**
 * One coding agent's page in AI providers (frame 2.19): its key when it takes one, its own rows (Claude Code's are
 * `claudeRows`), and where its program is, one row each, nothing folded and nothing under a label (the owner, 18
 * December). Program location is the path that runs, which Choose… replaces.
 */
export default function CliDetail({ cli, version, configuredPath, onChoosePath, claudeRows }: {
  cli: CliDef;
  version?: CliVersions[string];
  configuredPath?: string;
  onChoosePath: (path: string) => void;
  claudeRows?: ReactNode;
}) {
  const { keys, readKeys } = useShownClis();
  const keyState = cli.keyId ? keys?.find((k) => k.id === cli.keyId) ?? null : null;
  const path = configuredPath || version?.path || null;

  const choose = async () => {
    const picked = await window.electronAPI?.dialog?.openFiles?.();
    if (picked?.[0]) onChoosePath(picked[0]);
  };

  return (
    <div data-cli-detail={cli.id} className="divide-y divide-border">
      {cli.keyId && <KeyRow cli={cli} state={keyState} onChanged={readKeys} />}
      {cli.id === 'claude' && claudeRows}
      {cli.id === 'qwen-code' && <QwenCodeRows />}
      {/* Claude Code's Program location is where a search for it, or a link, scrolls to (#settings-block-cli). */}
      <div id={cli.id === 'claude' ? 'settings-block-cli' : undefined} className="scroll-mt-4">
        <SettingsRow
          label="Program location"
          control={
            <div className="flex min-w-0 items-center justify-end gap-2">
              <span data-cli-path={path ? '' : undefined} className="min-w-0 truncate font-mono text-[10.5px] text-muted-foreground">
                {path ? tildePath(path) : version?.loading ? 'looking' : 'not found'}
              </span>
              <Button variant="secondary" size="sm" onClick={() => { void choose(); }}>Choose…</Button>
            </div>
          }
        />
      </div>
    </div>
  );
}

/**
 * A CLI's API key: whether one is set and under which variable, never the key.
 * Set takes what is pasted and forgets it; clear asks once.
 */
function KeyRow({ cli, state, onChanged }: { cli: CliDef; state: CliKeyState | null; onChanged: () => Promise<void> }) {
  const [draft, setDraft] = useState('');
  const [replacing, setReplacing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { setDraft(''); setReplacing(false); setConfirming(false); setError(null); }, [cli.id]);

  const set = async (patch: { key?: string | null; envVar?: string | null }) => {
    if (!cli.keyId) return;
    setBusy(true);
    setError(null);
    try {
      const result = await window.electronAPI?.cliKeys?.set(cli.keyId, patch);
      if (!result?.success) { setError(`Not saved: ${result?.error || 'Tars could not save it.'}`); return; }
      setDraft('');
      setReplacing(false);
      setConfirming(false);
      await onChanged();
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <SettingsRow
        label="API key"
        control={state?.hasKey && !replacing ? (
          <div className="flex items-center gap-2">
            <span className="flex items-center gap-1.5 text-[11.5px] text-success"><StatusSquare tone="running" />a key is set</span>
            <Button size="sm" className="font-mono" onClick={() => setReplacing(true)}>replace</Button>
            <Button size="sm" className="font-mono" onClick={() => setConfirming(true)}>clear</Button>
          </div>
        ) : (
          <div className="flex items-center gap-2">
            <PasswordInput
              width="control"
              aria-label={`${cli.name} API key`}
              value={draft}
              autoComplete="off"
              onChange={(e) => setDraft(e.target.value)}
              placeholder="Paste a key"
            />
            <Button size="sm" variant="primary" disabled={busy || !draft.trim()} onClick={() => set({ key: draft.trim() })}>set</Button>
            {replacing && <Button size="sm" className="font-mono" onClick={() => { setReplacing(false); setDraft(''); }}>cancel</Button>}
          </div>
        )}
      />
      {state && !state.envVarFixed && state.envVarChoices.length > 0 && (
        <SettingsRow
          label="Key variable"
          control={
            <Dropdown
              className="w-[220px]"
              ariaLabel={`${cli.name} key variable`}
              value={state.envVar ?? ''}
              onChange={(value) => set({ envVar: value })}
              options={state.envVarChoices.map((choice) => ({ value: choice, label: choice }))}
            />
          }
        />
      )}
      {confirming && (
        <div role="alertdialog" aria-label={`Clear ${cli.name}'s key`} className="my-2 flex items-center gap-3 px-3 py-2 bg-secondary border border-border">
          <StatusSquare tone="waiting" />
          <p className="flex-1 text-[12px] text-foreground">{`Clear ${cli.name}'s key? Its agents go back to their own sign-in at their next start.`}</p>
          <Button size="sm" className="font-mono" onClick={() => setConfirming(false)}>cancel</Button>
          <Button size="sm" className="font-mono" disabled={busy} onClick={() => set({ key: null })}>clear</Button>
        </div>
      )}
      {error && <p className="pb-2 text-[11.5px] text-danger">{error}</p>}
    </>
  );
}

/**
 * Qwen Code's own row (PR 461): its models, read from the CLI's settings (models.ofCli).
 */
function QwenCodeRows() {
  const [models, setModels] = useState<Array<{ id: string; name: string }> | null>(null);
  useEffect(() => {
    let live = true;
    window.electronAPI?.models?.ofCli('qwen-code')
      .then((res) => { if (live) setModels(res?.models ?? []); })
      .catch(() => { if (live) setModels([]); });
    return () => { live = false; };
  }, []);
  return (
    <SettingsRow
      label="Models"
      control={
        <span aria-label="Qwen Code models" className="min-w-0 truncate font-mono text-[11.5px] text-foreground">
          {models === null ? 'reading' : models.length ? models.map((m) => m.name).join(' · ') : 'none'}
        </span>
      }
    />
  );
}
