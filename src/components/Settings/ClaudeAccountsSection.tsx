'use client';

import { useEffect, useState } from 'react';
import { Plus } from 'lucide-react';
import { Button, DialogShell, StatusSquare } from '@/components/ui';
import type { ClaudeAccountState } from '@/types/electron';
import { useClaudeAccounts } from '@/hooks/useClaudeAccounts';
import { DEFAULT_ACCOUNT_ID, MAX_ACCOUNTS, accountNote, allAtLimit, isThreshold, moveInOrder } from '@/lib/claude-accounts';
import { PageSection } from './SettingsBlock';
import { SettingsRow } from './SettingsRow';
import { Toggle } from '@/components/ui/Toggle';
import { ClaudeAccountRow, ThresholdFields } from './ClaudeAccountRow';
import { ClaudeAccountLoginModal } from './ClaudeAccountLoginModal';

/** One line above the rows, in its tone: main's refusal, or every account at its limit. */
const notice = (tone: 'error' | 'waiting', text: string) => (
  <div key={text} data-settings-row className="py-3 shrink-0 border-t border-border">
    <div className="flex items-center gap-2 px-2.5 py-2 bg-secondary border border-border">
      <StatusSquare tone={tone} />
      <span className={`text-[13.5px] leading-snug ${tone === 'error' ? 'text-status-error' : 'text-foreground'}`}>{text}</span>
    </div>
  </div>
);

/**
 * Settings, Agents, Claude Code, Accounts (15.194 and 15.196 of design/b/settings.pen): several Claude subscriptions,
 * each a Claude Code folder signed in by Claude Code itself, and the two thresholds that move agents between them. Off
 * by default, and its switch stays the first row: the frame shows it on. On #263's channels (DESIGN-COMPTES-CLAUDE.md,
 * B6).
 */
export const ClaudeAccountsSection = () => {
  const { view, error, actions } = useClaudeAccounts();
  const [login, setLogin] = useState<{ accountId?: string } | null>(null);
  const [removing, setRemoving] = useState<ClaudeAccountState | null>(null);
  // The notes say times ("at its limit until 21:40"): read again every half minute.
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const tick = setInterval(() => setNow(new Date()), 30_000);
    return () => clearInterval(tick);
  }, []);

  const on = view?.settings.enabled === true;
  const accounts = view?.accounts ?? [];
  const ids = accounts.map(a => a.id);
  const full = accounts.length >= MAX_ACCOUNTS;
  const limit = on && view ? allAtLimit(view, now) : null;
  // A registry main cannot read is said for as long as the view says so; a
  // change it refuses in the meantime says the same sentence, said once.
  const refusals = [...new Set([view?.registryError, error])].filter((s): s is string => !!s);

  return (
    <PageSection
      title="Accounts"
      action={on && view ? (
        <Button variant="primary" disabledReason={full && 'Five accounts at most'} onClick={() => setLogin({})}>
          <Plus className="w-3.5 h-3.5" aria-hidden />
          Add an account
        </Button>
      ) : undefined}
    >
      {refusals.map(text => notice('error', text))}

      <SettingsRow
        label="Use several Claude subscriptions"
        control={
          <Toggle
            label="Use several Claude subscriptions"
            enabled={on}
            disabled={!view}
            onChange={() => { if (view) void actions.setEnabled(!on); }}
          />
        }
      />

      {on && view && (
        <>
          {limit && notice('waiting', `Every account is at its limit. Agents resume at ${limit.at} when ${limit.label} resets.`)}

          {accounts.map((a, i) => (
            <ClaudeAccountRow
              key={a.id}
              account={a}
              first={i === 0}
              last={i === accounts.length - 1}
              fiveHourThreshold={view.settings.fiveHourThreshold}
              weeklyThreshold={view.settings.weeklyThreshold}
              note={accountNote(a, view, now)}
              onMove={delta => { void actions.reorder(moveInOrder(ids, i, delta)); }}
              onToggle={() => { void actions.setAccountEnabled({ id: a.id, enabled: !a.enabled }); }}
              onRename={label => { void actions.rename({ id: a.id, label }); }}
              onRemove={a.id === DEFAULT_ACCOUNT_ID ? undefined : () => setRemoving(a)}
              onSignIn={() => setLogin({ accountId: a.id })}
            />
          ))}

          <SettingsRow
            wrap
            label="Move agents at"
            control={
              <ThresholdFields
                fiveHour={view.settings.fiveHourThreshold}
                weekly={view.settings.weeklyThreshold}
                onSave={p => { if (isThreshold(p.fiveHour) && isThreshold(p.weekly)) void actions.setThresholds(p); }}
              />
            }
          />
        </>
      )}

      {login && <ClaudeAccountLoginModal accountId={login.accountId} onClose={() => setLogin(null)} />}

      {removing && (
        <DialogShell
          onClose={() => setRemoving(null)}
          width={460}
          title={`Remove ${removing.label}?`}
          subtitle="Claude Code signs its folder out, and Tars moves the folder to the Trash. Its agents move to another account as their turns end."
          footerRight={
            <>
              <Button variant="secondary" onClick={() => setRemoving(null)}>Cancel</Button>
              <Button
                variant="danger"
                onClick={() => {
                  const id = removing.id;
                  setRemoving(null);
                  void actions.remove(id);
                }}
              >
                {`Remove ${removing.label}`}
              </Button>
            </>
          }
        />
      )}
    </PageSection>
  );
};
