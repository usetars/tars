import { useCallback, useEffect, useState } from 'react';
import { Info, RotateCw } from 'lucide-react';
import { Button } from '@/components/ui';
import { ipcReason } from '@/lib/ipc-error';
import { SettingsRow } from './SettingsRow';
import { Toggle } from './Toggle';
import type { ClaudeSettings } from './types';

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

/** A label with the « i » whose infobulle holds the sentence the row itself never shows (the page type of 18/12). */
function Label({ text, tip }: { text: string; tip: string }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      {text}
      <span title={tip} aria-label={tip} className="inline-flex text-muted-foreground"><Info className="w-3 h-3" /></span>
    </span>
  );
}

/** The value under a label: one state, mono, in its tone. */
function Value({ text, tone = 'idle' }: { text: string; tone?: 'idle' | 'error' }) {
  return <span className={`font-mono text-[10.5px] ${tone === 'error' ? 'text-status-error' : 'text-muted-foreground'}`}>{text}</span>;
}

type SwitchState = ReturnType<typeof useOwnerSwitch>;

/** A switch row: its value under the label, or why it could not be read or changed, with Try again when unread. */
function SwitchRow({ label, tip, sw, onWords }: { label: string; tip: string; sw: SwitchState; onWords: string }) {
  const unread = sw.on === null;
  const value = sw.error
    ? <Value tone="error" text={`${unread ? 'could not read it' : 'not changed'} · ${sw.error.replace(/[.\s]+$/, '')}`} />
    : sw.on === null ? <Value text="reading" /> : <Value text={sw.on ? `on · ${onWords}` : 'off'} />;
  return (
    <SettingsRow
      label={<Label text={label} tip={tip} />}
      description={value}
      control={unread
        ? (sw.error ? <Button size="sm" onClick={() => { sw.read(); }}><RotateCw className="w-3.5 h-3.5" />Try again</Button> : null)
        : <Toggle enabled={!!sw.on} onChange={() => { void sw.flip(); }} disabled={sw.busy} label={label} />}
    />
  );
}

/**
 * Permissions, block « When an agent asks » (frames c3 3.01 to 3.03, design/settings-1812/c3-permissions-traces.pen):
 * the owner's two switches, a team lead answering its team members' questions (BAC-906, on by default), and Claude
 * in Chrome acting without asking (2.0.7, off by default).
 */
export const PermissionsSection = () => {
  const leads = useOwnerSwitch(typeof window === 'undefined' ? undefined : window.electronAPI?.leadsAnswerWorkers);
  const chrome = useOwnerSwitch(typeof window === 'undefined' ? undefined : window.electronAPI?.chromeWithoutAsking);
  return (
    <>
      <SwitchRow
        label="Team leads answer their team members' questions"
        // What main does (the Audit's M1 on #928): Claude Code, Qwen Code and Codex members, a lead in Never ask.
        tip="When a team member asks to do something, the agent that gave it the task, or else the team lead, allows or refuses it, when that agent runs in Never ask. Your own answer always wins."
        sw={leads}
        onWords="Claude Code, Qwen Code, Codex"
      />
      <SwitchRow
        label="Claude in Chrome acts without asking"
        tip="Claude in Chrome's actions in your browser run with no question, for every agent."
        sw={chrome}
        onWords="every agent"
      />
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
  if (rules.length === 0) return <SettingsRow label={<span data-permission-rule-none className="text-muted-foreground">none</span>} />;
  return (
    <>
      {rules.map((rule, i) => (
        <SettingsRow key={`${i}-${rule}`} label={<span data-permission-rule={kind} className="font-mono">{rule}</span>} />
      ))}
    </>
  );
};
