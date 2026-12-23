import { useCallback, useEffect, useState } from 'react';
import { RotateCw } from 'lucide-react';
import { Button } from '@/components/ui';
import { ipcReason } from '@/lib/ipc-error';
import { SettingsRow } from './SettingsRow';
import { Toggle } from '@/components/ui/Toggle';
import type { ClaudeSettings } from './types';
import type { OverseerAutoRule } from '@/types/electron';

type OwnerSwitchApi = { get: () => Promise<{ on: boolean }>; set: (on: boolean) => Promise<{ success: boolean; on: boolean; error?: string }> };

/**
 * One of the owner's switches (kept in ~/.tars-private, set only from the window, each by its own channel): its value
 * as main has it, and a set that shows main's answer. Unread, or refused, the row says so in its value and offers
 * Try again instead of a switch: a switch drawn on or off that is not is worse than none.
 */
function useOwnerSwitch(api: OwnerSwitchApi | undefined) {
  const [on, setOn] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const read = useCallback(() => {
    let live = true;
    if (!api) { setError('this window cannot ask Tars for it'); return () => { live = false; }; }
    setError(null);
    api.get()
      .then(r => { if (live) setOn(r.on); })
      .catch((err: unknown) => { if (live) setError(ipcReason(err, 'Tars did not answer')); });
    return () => { live = false; };
  }, [api]);
  useEffect(() => read(), [read]);
  const flip = useCallback(async () => {
    if (!api || on === null || busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api.set(!on);
      setOn(r.on);
      if (!r.success) setError(r.error ?? 'Tars refused it');
    } catch (err) {
      setError(ipcReason(err, 'Tars did not answer'));
    } finally {
      setBusy(false);
    }
  }, [api, on, busy]);
  return { on, busy, error, flip, read };
}

/** The value under a label: one state, mono, in its tone. */
function Value({ text, tone = 'idle' }: { text: string; tone?: 'idle' | 'error' }) {
  return <span className={`font-mono text-[10.5px] ${tone === 'error' ? 'text-status-error' : 'text-muted-foreground'}`}>{text}</span>;
}

type SwitchState = ReturnType<typeof useOwnerSwitch>;

/** Why a switch could not be read or changed, the one line a row may have under its label. */
const failed = (unread: boolean, error: string) =>
  <Value tone="error" text={`${unread ? 'could not read it' : 'not changed'} · ${error.replace(/[.\s]+$/, '')}`} />;

/** A switch row: one label, and under it only why it could not be read or changed, with Try again when unread. */
function SwitchRow({ label, sw }: { label: string; sw: SwitchState }) {
  const unread = sw.on === null;
  return (
    <SettingsRow
      label={label}
      description={sw.error ? failed(unread, sw.error) : undefined}
      control={unread
        ? (sw.error ? <Button size="sm" onClick={() => { sw.read(); }}><RotateCw className="w-3.5 h-3.5" />Try again</Button> : null)
        : <Toggle enabled={!!sw.on} onChange={() => { void sw.flip(); }} disabled={sw.busy} label={label} />}
    />
  );
}

/**
 * Permissions, block « When an agent asks » (frames c3 3.01 to 3.03, design/settings-1812/c3-permissions-traces.pen):
 * the owner's two switches, an orchestrator answering its agents' questions (BAC-906, on by default), and Claude in
 * Chrome acting without asking (2.0.7, off by default). One label per row, nothing under it but a failure.
 */
export const PermissionsSection = () => {
  const leads = useOwnerSwitch(typeof window === 'undefined' ? undefined : window.electronAPI?.leadsAnswerWorkers);
  const chrome = useOwnerSwitch(typeof window === 'undefined' ? undefined : window.electronAPI?.chromeWithoutAsking);
  return (
    <>
      {/* « Orchestrator », never « team lead » (the owner's Q4 of 18 December). */}
      <SwitchRow label="Orchestrators answer their agents' questions" sw={leads} />
      <SwitchRow label="Claude in Chrome acts without asking" sw={chrome} />
    </>
  );
};

/**
 * Permissions, blocks « Always allowed in Claude Code » and « Never allowed in Claude Code »: Claude Code's own
 * rules, read from its settings, one per row. Nothing here writes them. Not read, the row says so; none, it says none.
 */
export const PermissionRules = ({ kind, settings }: { kind: 'allow' | 'deny'; settings: ClaudeSettings | null }) => {
  if (!settings) return <SettingsRow label={<span className="text-muted-foreground">not read</span>} description={<Value tone="error" text="Tars could not read Claude Code's settings" />} />;
  const rules = (kind === 'allow' ? settings.permissions?.allow : settings.permissions?.deny) ?? [];
  if (rules.length === 0) return <SettingsRow list label={<span data-permission-rule-none className="text-muted-foreground">none</span>} />;
  return (
    <>
      {rules.map((rule, i) => (
        <SettingsRow list key={`${i}-${rule}`} label={<span data-permission-rule={kind} className="font-mono text-[13px] font-normal">{rule}</span>} />
      ))}
    </>
  );
};

/**
 * « Your answers », the last row of « When an agent asks » (15.185 of design/b/settings.pen). It opens the answers Tars
 * keeps for you (15.179) once the window can read them; until then it is a name, with no count and no way in.
 */
export const YourAnswersRow = () => <SettingsRow label="Your answers" />;

type OverseerApi = NonNullable<NonNullable<Window['electronAPI']>['overseer']>;

/**
 * Permissions, the untitled block under « When an agent asks » (frames c3 3.01 to 3.03): what the supervisor may do
 * without asking, one switch per rule main offers (nudge an agent waiting for you, restart one that has errored), each
 * named by main. Moved from Memory (the owner's Q12 of 18 December). One label per row, nothing under it but a failure.
 */
export const SupervisorSwitches = () => {
  const [rules, setRules] = useState<OverseerAutoRule[] | null>(null);
  const [enabled, setEnabled] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const api: OverseerApi | undefined = typeof window === 'undefined' ? undefined : window.electronAPI?.overseer;

  const read = useCallback(() => {
    let live = true;
    if (!api) { setError('this window cannot ask Tars for it'); return () => { live = false; }; }
    setError(null);
    Promise.all([api.autoActions(), api.settings()])
      .then(([available, settings]) => { if (live) { setRules(available); setEnabled(settings.autoActions ?? []); } })
      .catch((err: unknown) => { if (live) setError(ipcReason(err, 'Tars did not answer')); });
    return () => { live = false; };
  }, [api]);
  useEffect(() => read(), [read]);

  const flip = async (id: string) => {
    if (!api || busy) return;
    const next = enabled.includes(id) ? enabled.filter(x => x !== id) : [...enabled, id];
    setBusy(true);
    setError(null);
    try {
      // Main answers with what it stored: the list after any rule it does not know is dropped.
      const r = await api.setSettings({ autoActions: next });
      if (r?.settings) setEnabled(r.settings.autoActions ?? []);
      if (r && !r.success) setError(r.error ?? 'Tars refused it');
    } catch (err) {
      setError(ipcReason(err, 'Tars did not answer'));
    } finally {
      setBusy(false);
    }
  };

  if (rules === null) {
    return (
      // As the rules' rows do when Claude Code's settings are unread (frame 3.03): no names to show until main gives them.
      <SettingsRow
        label={<span className="text-muted-foreground">{error ? 'not read' : 'reading'}</span>}
        description={error ? failed(true, error) : undefined}
        control={error ? <Button size="sm" onClick={() => { read(); }}><RotateCw className="w-3.5 h-3.5" />Try again</Button> : null}
      />
    );
  }
  return (
    <>
      {rules.map(rule => (
        <SettingsRow
          key={rule.id}
          label={rule.label}
          description={error ? failed(false, error) : undefined}
          control={<Toggle enabled={enabled.includes(rule.id)} onChange={() => { void flip(rule.id); }} disabled={busy} label={rule.label} />}
        />
      ))}
    </>
  );
};
