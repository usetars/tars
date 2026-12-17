import { useCallback, useEffect, useState } from 'react';
import { Input } from '@/components/ui';
import { ipcReason } from '@/lib/ipc-error';
import { SettingsRow } from './SettingsRow';
import { Toggle } from './Toggle';
import type { ClaudeSettings } from './types';

type OwnerSwitchApi = { get: () => Promise<{ on: boolean }>; set: (on: boolean) => Promise<{ success: boolean; on: boolean; error?: string }> };

/**
 * One of the owner's switches (kept in ~/.tars-private, set only from the window, each by its own channel): its value
 * as main has it, and a set that shows main's answer. Unread, or refused, the switch says so in its hint and is not
 * offered: a switch drawn on or off that is not is worse than none.
 */
function useOwnerSwitch(api: OwnerSwitchApi | undefined) {
  const [on, setOn] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    if (!api) { setError('this window cannot ask Tars for it'); return; }
    api.get()
      .then(r => { if (live) setOn(r.on); })
      .catch((err: unknown) => { if (live) setError(ipcReason(err, 'the call failed')); });
    return () => { live = false; };
  }, [api]);
  const flip = useCallback(async () => {
    if (!api || on === null || busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api.set(!on);
      setOn(r.on);
      if (!r.success) setError(r.error ?? 'Tars refused it');
    } catch (err) {
      setError(ipcReason(err, 'the call failed'));
    } finally {
      setBusy(false);
    }
  }, [api, on, busy]);
  return { on, busy, error, flip };
}

interface PermissionsSectionProps {
  settings: ClaudeSettings | null;
}

/**
 * The rules live in the CLI's own settings file and nothing here writes them
 * back yet: this section receives `settings` and no setter, so both fields are
 * read-only.
 *
 * "Edit the CLI's own settings file" was the whole explanation, which is not
 * actionable when the app runs fifteen different CLIs. The file is named now,
 * because these rules come from the one Tars actually reads.
 */
const SETTINGS_FILE = '~/.claude/settings.json';
export const PermissionsSection = ({ settings }: PermissionsSectionProps) => {
  const allow = settings?.permissions?.allow ?? [];
  const deny = settings?.permissions?.deny ?? [];
  // The owner's two switches (frame `Settings · Permissions`): a worker's lead answers its questions (BAC-906, on by
  // default), and Claude in Chrome acts without asking (2.0.7, off by default).
  const leads = useOwnerSwitch(typeof window === 'undefined' ? undefined : window.electronAPI?.leadsAnswerWorkers);
  const chrome = useOwnerSwitch(typeof window === 'undefined' ? undefined : window.electronAPI?.chromeWithoutAsking);
  const hint = (sw: { on: boolean | null; error: string | null }, text: string) =>
    !sw.error ? text : `${sw.on === null ? 'Could not read it' : 'Not changed'}: ${sw.error.replace(/[.\s]+$/, '')}.`;

  return (
    <>
      <SettingsRow
        label="Leads answer their workers' questions"
        // What main does tonight (the Audit's M1 on #928): Claude Code, Qwen Code and Codex workers, a lead in bypass.
        description={hint(leads, 'Claude Code, Qwen Code and Codex workers. The agent that handed the task, else the orchestrator, when it runs in bypass, allows or denies; your own answer wins.')}
        wrap
        control={leads.on !== null && (
          <Toggle enabled={leads.on} onChange={leads.flip} disabled={leads.busy} label="Leads answer their workers' questions" />
        )}
      />

      <SettingsRow
        label="Claude in Chrome acts without asking"
        description={hint(chrome, 'Its browser actions run with no question, for every agent.')}
        control={chrome.on !== null && (
          <Toggle enabled={chrome.on} onChange={chrome.flip} disabled={chrome.busy} label="Claude in Chrome acts without asking" />
        )}
      />

      <SettingsRow
        label="Always allow"
        description={`Actions every CLI agent may run without asking. Read from ${SETTINGS_FILE}.`}
        control={
          <Input
            mono
            width="control"
            readOnly
            value={allow.join(', ')}
            placeholder="nothing set"
            title={`Read-only here. Edit ${SETTINGS_FILE} to change it.`}
          />
        }
      />

      <SettingsRow
        label="Always deny"
        description={`Actions refused whatever the agent asks for. Read from ${SETTINGS_FILE}.`}
        control={
          <Input
            mono
            width="control"
            readOnly
            value={deny.join(', ')}
            placeholder="nothing set"
            title={`Read-only here. Edit ${SETTINGS_FILE} to change it.`}
          />
        }
      />
    </>
  );
};
