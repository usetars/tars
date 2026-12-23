'use client';

import { useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Ellipsis, Pencil, Trash2 } from 'lucide-react';
import { Button, Input, Menu, MenuItem, MenuRule, StatusSquare } from '@/components/ui';
import type { ClaudeAccountState, ClaudeAccountWindow } from '@/types/electron';
import { accountFolder, accountWord, formatReset, isThreshold, meterTone, whoLine, type AccountNote, type MeterTone } from '@/lib/claude-accounts';
import { Toggle } from '@/components/ui/Toggle';

const WORD_INK = { idle: 'text-text-muted', running: 'text-status-running', waiting: 'text-status-waiting' } as const;
const NOTE_INK: Record<AccountNote['tone'], string> = {
  muted: 'text-text-secondary',
  secondary: 'text-text-secondary',
  waiting: 'text-status-waiting',
  error: 'text-status-error',
};
const BAR_INK: Record<MeterTone, string> = { normal: 'bg-primary', near: 'bg-status-waiting', full: 'bg-status-error' };
const VALUE_INK: Record<MeterTone, string> = { normal: 'text-text-secondary', near: 'text-status-waiting', full: 'text-status-error' };

/**
 * One window of an account's use: 5 h or the week. The bar is its use, the tick its threshold; past the tick the bar
 * takes the waiting colour, at the limit the error colour. When it resets is in its tip.
 */
export function UsageMeter({ label, window, threshold }: { label: string; window: ClaudeAccountWindow; threshold: number }) {
  const pct = Math.round(window.usedPercentage);
  const tone = meterTone(window.usedPercentage, threshold);
  return (
    <div className="flex items-center gap-2 leading-none" title={`resets ${formatReset(window.resetsAt, new Date())}`}>
      <span className="w-8 shrink-0 font-mono text-[11.5px] text-text-muted">{label}</span>
      <span className="relative w-[120px] h-[9px] shrink-0">
        <span className="absolute inset-x-0 top-[2px] h-[5px] bg-secondary" />
        <span data-meter="used" className={`absolute left-0 top-[2px] h-[5px] ${BAR_INK[tone]}`} style={{ width: `${Math.min(pct, 100)}%` }} />
        <span data-meter="threshold" className="absolute top-0 h-[9px] w-px bg-text-muted" style={{ left: `${threshold}%` }} />
      </span>
      <span className={`w-[34px] shrink-0 font-mono text-[11.5px] ${VALUE_INK[tone]}`}>{`${pct}%`}</span>
    </div>
  );
}

interface ClaudeAccountRowProps {
  account: ClaudeAccountState;
  first: boolean;
  last: boolean;
  fiveHourThreshold: number;
  weeklyThreshold: number;
  /** What the page has to say about it: why it takes no agent, or where they go. */
  note: AccountNote | null;
  onMove: (delta: -1 | 1) => void;
  onToggle: () => void;
  onRename: (label: string) => void;
  /** Absent on account 1: Claude Code's own folder stays. */
  onRemove?: () => void;
  onSignIn: () => void;
}

const ICON = 'w-[15px] h-[15px]';

/**
 * One Claude account on Claude Code's page (15.194 of design/b/settings.pen): its name and what Claude Code says about it,
 * its two windows of use, whether agents go to it, and a menu (15.196) that renames, moves or removes it.
 */
export function ClaudeAccountRow({
  account, first, last, fiveHourThreshold, weeklyThreshold, note,
  onMove, onToggle, onRename, onRemove, onSignIn,
}: ClaudeAccountRowProps) {
  const [renaming, setRenaming] = useState(false);
  const [menu, setMenu] = useState(false);
  const more = useRef<HTMLButtonElement>(null);
  const [draft, setDraft] = useState(account.label);
  const { word, tone } = accountWord(account);
  const who = whoLine(account);
  const folder = accountFolder(account);
  const measured = account.signedIn === true && (account.fiveHour !== null || account.sevenDay !== null);

  // An empty label, or the one it has, sends nothing: main would refuse the
  // first and has the second already.
  const finishRename = (keep: boolean) => {
    const label = draft.trim();
    setRenaming(false);
    if (keep && label && label !== account.label) onRename(label);
  };
  const act = (what: () => void) => () => { setMenu(false); what(); };

  return (
    <div data-settings-row data-account-row={account.id} className="min-h-[68px] py-3 shrink-0 flex items-center gap-4 border-t border-border">
      <div className="min-w-0 flex-1 flex flex-col gap-0.5">
        <div className="flex items-center gap-3.5 min-w-0">
          {renaming ? (
            <span className="w-[180px] shrink-0">
              <Input
                compact
                autoFocus
                maxLength={40}
                aria-label={`Name of ${account.label}`}
                value={draft}
                onChange={e => setDraft(e.target.value)}
                onBlur={() => finishRename(true)}
                onKeyDown={e => {
                  if (e.key === 'Enter') { e.preventDefault(); finishRename(true); }
                  if (e.key === 'Escape') { e.preventDefault(); finishRename(false); }
                }}
              />
            </span>
          ) : <span data-settings-label title={account.label} className="min-w-0 max-w-[60%] shrink-0 truncate text-[16px] font-medium leading-[1.45] text-foreground">{account.label}</span>}
          <span data-account-who title={[who, folder].filter(Boolean).join('\n')} className="min-w-0 truncate font-mono text-[12px] text-text-muted">{who ?? folder}</span>
        </div>
        {note && <p className={`text-[13.5px] leading-[1.45] ${NOTE_INK[note.tone]}`}>{note.text}</p>}
        {account.error && <p className="text-[13.5px] leading-[1.45] text-status-error">{account.error}</p>}
      </div>

      <span className={`shrink-0 inline-flex items-center gap-1.5 font-mono text-[11.5px] ${WORD_INK[tone]}`}><StatusSquare tone={tone} />{word}</span>
      {measured && (
        <div className="shrink-0 flex flex-col gap-1.5">
          {account.fiveHour && <UsageMeter label="5 h" window={account.fiveHour} threshold={fiveHourThreshold} />}
          {account.sevenDay && <UsageMeter label="week" window={account.sevenDay} threshold={weeklyThreshold} />}
        </div>
      )}
      {account.signedIn === false && <Button size="sm" className="shrink-0" onClick={onSignIn}>Sign in</Button>}
      {/* Off can always be chosen; on only once Claude Code says it is signed in. */}
      <Toggle label={`Use ${account.label}`} enabled={account.enabled} onChange={onToggle} disabled={!account.enabled && account.signedIn !== true} />
      <button
        ref={more}
        type="button"
        aria-label={`Actions of ${account.label}`}
        aria-haspopup="menu"
        aria-expanded={menu}
        onClick={() => setMenu(open => !open)}
        className={`w-8 h-8 shrink-0 inline-flex items-center justify-center cursor-pointer text-text-secondary hover:text-foreground hover:bg-secondary ${menu ? 'bg-secondary' : ''}`}
      >
        <Ellipsis className="w-4 h-4" aria-hidden />
      </button>
      {menu && (
        <Menu anchor={more} align="right" gap={6} width={180} label={`Actions of ${account.label}`} onClose={() => setMenu(false)}>
          <MenuItem icon={<Pencil className={ICON} />} onClick={act(() => { setDraft(account.label); setRenaming(true); })}>Rename</MenuItem>
          {!first && <MenuItem icon={<ArrowUp className={ICON} />} onClick={act(() => onMove(-1))}>Move up</MenuItem>}
          {!last && <MenuItem icon={<ArrowDown className={ICON} />} onClick={act(() => onMove(1))}>Move down</MenuItem>}
          {onRemove && <MenuRule />}
          {onRemove && <MenuItem danger icon={<Trash2 className={ICON} />} onClick={act(onRemove)}>Remove</MenuItem>}
        </Menu>
      )}
    </div>
  );
}

/**
 * The two thresholds, each a whole percentage from 50 to 100. A value main
 * would refuse is put back at once and said, never sent.
 */
export function ThresholdFields({ fiveHour, weekly, onSave }: { fiveHour: number; weekly: number; onSave: (p: { fiveHour: number; weekly: number }) => void }) {
  const [five, setFive] = useState(String(fiveHour));
  const [week, setWeek] = useState(String(weekly));
  const [refused, setRefused] = useState(false);
  const sent = useRef({ fiveHour, weekly });

  // Main's values win whenever they change, from another window or a refusal.
  // Its answer to what was just sent changes nothing on screen: whatever was
  // typed since is newer, and its own blur decides it.
  useEffect(() => {
    if (fiveHour === sent.current.fiveHour && weekly === sent.current.weekly) return;
    setFive(String(fiveHour));
    setWeek(String(weekly));
    sent.current = { fiveHour, weekly };
  }, [fiveHour, weekly]);

  const commit = () => {
    const next = { fiveHour: Number(five), weekly: Number(week) };
    if (!isThreshold(next.fiveHour) || !isThreshold(next.weekly)) {
      setFive(String(sent.current.fiveHour));
      setWeek(String(sent.current.weekly));
      setRefused(true);
      return;
    }
    setRefused(false);
    if (next.fiveHour === sent.current.fiveHour && next.weekly === sent.current.weekly) return;
    sent.current = next;
    onSave(next);
  };
  const field = (label: string, name: string, value: string, set: (v: string) => void) => (
    <label className="flex items-center gap-1.5">
      <span className="font-mono text-[12px] text-text-muted">{label}</span>
      <span className="w-16">
        <Input
          mono
          inputMode="numeric"
          aria-label={name}
          value={value}
          onChange={e => set(e.target.value)}
          onBlur={commit}
          onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); commit(); } }}
        />
      </span>
      <span className="font-mono text-[12px] text-text-muted">%</span>
    </label>
  );

  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex items-center gap-3">
        {field('5 h', '5 h threshold', five, setFive)}
        {field('week', 'Weekly threshold', week, setWeek)}
      </div>
      {refused && <p className="text-[13.5px] text-status-error">A threshold is a whole percentage from 50 to 100.</p>}
    </div>
  );
}
