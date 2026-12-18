'use client';

import { useState } from 'react';
import type { ReactNode } from 'react';
import { ChevronDown, ChevronRight, Info } from 'lucide-react';
import { StatusBadge, StatusSquare } from '@/components/ui';
import type { StatusTone } from '@/components/ui';

/**
 * The pieces chapter 4 of the settings redesign (design/settings-1812/c4-integrations-hermes.pen) draws on every
 * Integrations and Hermes page: the state line under the page's purpose, the caption that opens a group of rows, the
 * block that says what does not work and the one step that fixes it, and Advanced, closed until opened.
 */

/** An explanation that must exist, out of the row: an "i" of 14 whose tooltip says it (the page type of 18 December). */
export function InfoTip({ children }: { children: string }) {
  return (
    <span role="img" aria-label={children} title={children} className="inline-flex shrink-0 text-muted-foreground hover:text-foreground cursor-help">
      <Info className="w-3.5 h-3.5" />
    </span>
  );
}

/**
 * The block's state, a square and a few words in its tone (`on · last reply 14:02`), what the app is for in the "i"
 * beside it, and the block's own actions.
 */
export function SectionState({ tone, children, about, actions }: { tone: StatusTone; children: ReactNode; about?: string; actions?: ReactNode }) {
  return (
    <div data-settings-state={tone} className="shrink-0 px-4 py-3 flex items-center gap-4">
      <div className="min-w-0 flex-1 flex items-center gap-2">
        <StatusBadge tone={tone} className="font-mono text-[11px] min-w-0">
          <StatusSquare tone={tone} />
          <span className="truncate">{children}</span>
        </StatusBadge>
        {about && <InfoTip>{about}</InfoTip>}
      </div>
      {actions && <div className="flex items-center gap-2 shrink-0">{actions}</div>}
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

/** Advanced: what a user rarely sets, closed until its line is clicked. */
export function Advanced({ children, defaultOpen = false }: { children: ReactNode; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(o => !o)}
        className="shrink-0 w-full px-4 h-10 flex items-center gap-1.5 text-left text-xs text-muted-foreground hover:text-foreground transition-colors"
      >
        {open ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
        Advanced
      </button>
      {open && children}
    </>
  );
}
