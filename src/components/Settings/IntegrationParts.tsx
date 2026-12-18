'use client';

import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { StatusBadge, StatusSquare } from '@/components/ui';
import type { StatusTone } from '@/components/ui';

/**
 * The pieces chapter 4 of the settings redesign (design/settings-1812/c4-integrations-hermes.pen) draws on every
 * Integrations and Hermes page: the state line under the page's purpose, the caption that opens a group of rows, the
 * block that says what does not work and the one step that fixes it, and Advanced, closed until opened.
 */

/**
 * The block's state, a square and a few words in its tone (`on · last reply 14:02`), and the block's own actions. Under
 * them, `allows`: what the connection lets through (what leaves this computer, what a message sent there can make the
 * agents do), always in sight and whole, never in a tooltip (the Audit's rule on #955, 18 December).
 */
export function SectionState({ tone, children, allows, actions }: { tone: StatusTone; children: ReactNode; allows?: string; actions?: ReactNode }) {
  return (
    <div data-settings-state={tone} className="shrink-0 px-4 py-3">
      <div className="flex items-center gap-4">
        <StatusBadge tone={tone} className="font-mono text-[11px] min-w-0 flex-1">
          <StatusSquare tone={tone} />
          <span className="truncate">{children}</span>
        </StatusBadge>
        {actions && <div className="flex items-center gap-2 shrink-0">{actions}</div>}
      </div>
      {allows && <p data-settings-allows className="mt-1.5 max-w-[640px] text-xs leading-snug text-muted-foreground">{allows}</p>}
    </div>
  );
}

/** The caption above a group of rows (`WHO MAY TALK TO YOUR AGENTS · 2`), with an action at its end. */
export function GroupCaption({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="shrink-0 px-4 pt-4 pb-2 flex items-center gap-2">
      <span className="flex-1 text-[10px] uppercase tracking-[0.08em] text-muted-foreground">{children}</span>
      {action}
    </div>
  );
}

/** What does not work, in a box: its square, its title, a line, and the step that fixes it. */
export function StateBlock({ tone, title, children, actions }: {
  tone: StatusTone;
  title: string;
  children?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="shrink-0 px-4 py-3">
      <div role={tone === 'error' ? 'alert' : undefined} className="flex items-start gap-3 border border-border bg-secondary px-4 py-3">
        <StatusSquare tone={tone} size={8} className="mt-[5px]" />
        <div className="min-w-0 flex-1">
          <p className="text-[13px] font-semibold text-foreground">{title}</p>
          {children && <p className="mt-1 max-w-[560px] text-xs leading-snug text-muted-foreground">{children}</p>}
        </div>
        {actions && <div className="flex items-center gap-2 shrink-0">{actions}</div>}
      </div>
    </div>
  );
}

/**
 * Advanced: what a user rarely sets, closed until its line is clicked. `openWhen` opens it once it turns true (a saved
 * SSH connection, read after the first render): read on every render, not only the first (the Audit's BAS 1 on #957).
 * It holds no block of its own, so the shell's target (useSettingsTarget) never has to open it.
 */
export function Advanced({ children, openWhen = false }: { children: ReactNode; openWhen?: boolean }) {
  const [open, setOpen] = useState(openWhen);
  useEffect(() => { if (openWhen) setOpen(true); }, [openWhen]);
  return (
    <>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(o => !o)}
        className="shrink-0 w-full px-4 h-11 flex items-center gap-1.5 text-left text-xs text-muted-foreground hover:text-foreground transition-colors"
      >
        {open ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
        Advanced
      </button>
      {open && children}
    </>
  );
}
