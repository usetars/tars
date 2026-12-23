'use client';

import { useEffect, useState } from 'react';
import { Plus } from 'lucide-react';
import { Button, DialogShell, StatusSquare } from '@/components/ui';
import type { ClaudeAccountState } from '@/types/electron';
import { useClaudeAccounts } from '@/hooks/useClaudeAccounts';
import { DEFAULT_ACCOUNT_ID, MAX_ACCOUNTS, accountNote, allAtLimit, isThreshold, moveInOrder } from '@/lib/claude-accounts';
import { PageSection } from './SettingsBlock';
import { SettingsRow } from './SettingsRow';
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
 * Settings, Agents, Claude Code, Accounts (15.194, 15.196, 15.198 and 15.199 of design/b/settings.pen): one Claude Code
 * folder per subscription, signed in by Claude Code itself, and the two thresholds that move agents between them. With one
 * account there is nothing to choose, so its row has no switch and no menu; adding a second one is what turns several
 * accounts on, and removing the last one added turns them off. On #263's channels (DESIGN-COMPTES-CLAUDE.md, B6).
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
  // With the option off main does not ask Claude Code again when the window comes back: opening the page does.
  const off = view !== null && !on;
  useEffect(() => { if (off) void actions.refresh(); }, [off, actions]);
  const accounts = view?.accounts ?? [];
  const ids = accounts.map(a => a.id);
  const alone = accounts.length === 1;
  const full = accounts.length >= MAX_ACCOUNTS;
  const limit = on && view && !alone ? allAtLimit(view, now) : null;
  // A registry main cannot read is said for as long as the view says so; a
  // change it refuses in the meantime says the same sentence, said once.
  const refusals = [...new Set([view?.registryError, error])].filter((s): s is string => !!s);

  return (
    <PageSection
      title="Accounts"
      action={view ? (
        <Button variant="primary" disabledReason={full && 'Five accounts at most'} onClick={() => setLogin({})}>
          <Plus className="w-3.5 h-3.5" aria-hidden />
          Add an account
        </Button>
      ) : undefined}
    >
      {refusals.map(text => notice('error', text))}

      {view && (
        <>
          {limit && notice('waiting', `Every account is at its limit. Agents resume at ${limit.at} when ${limit.label} resets.`)}

          {/* Off, every agent runs on account 1, whatever the others' switches were left on. */}
          {accounts.map(a => (on ? a : { ...a, enabled: a.id === DEFAULT_ACCOUNT_ID })).map((a, i) => (
            <ClaudeAccountRow
              key={a.id}
              account={a}
              alone={alone}
              locked={!on && a.id === DEFAULT_ACCOUNT_ID && 'The only account in use'}
              first={i === 0}
              last={i === accounts.length - 1}
              fiveHourThreshold={view.settings.fiveHourThreshold}
              weeklyThreshold={view.settings.weeklyThreshold}
              note={accountNote(a, view, now)}
              onMove={delta => { void actions.reorder(moveInOrder(ids, i, delta)); }}
              onToggle={() => { void (on ? actions.setAccountEnabled({ id: a.id, enabled: !a.enabled }) : actions.turnOnWith(a.id)); }}
              onRename={label => { void actions.rename({ id: a.id, label }); }}
              onRemove={a.id === DEFAULT_ACCOUNT_ID ? undefined : () => setRemoving(a)}
              onSignIn={() => setLogin({ accountId: a.id })}
            />
          ))}

          {on && !alone && (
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
          )}
        </>
      )}

      {login && <ClaudeAccountLoginModal accountId={login.accountId} onClose={() => setLogin(null)} />}

      {removing && (
        <DialogShell
          onClose={() => setRemoving(null)}
          width={460}
          title={`Remove ${removing.label}?`}
          subtitle="Claude Code signs its folder out, and Tars moves the folder to the Trash. Its agents run on another account from their next start."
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
