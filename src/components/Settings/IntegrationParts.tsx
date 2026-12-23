'use client';

import type { ReactNode } from 'react';
import { StatusBadge, StatusSquare } from '@/components/ui';
import type { StatusTone } from '@/components/ui';

/**
 * The pieces of an integration's block and of Hermes's (design/settings-1812/c4-integrations-hermes.pen), laid on the page
 * as its rows are: the state line on top, the caption that opens a group of rows, and the block that says what does
 * not work and the one step that fixes it. No Advanced anywhere (the owner's series 2, 18 December).
 */

/** The block's state, a square and a few words in its tone (`on · as @tars-bot`), and the block's own actions. */
export function SectionState({ tone, children, actions }: { tone: StatusTone; children: ReactNode; actions?: ReactNode }) {
  return (
    <div data-settings-state={tone} className="shrink-0 min-h-[52px] py-2 flex items-center border-t border-border">
      <div className="min-w-0 flex-1 flex items-center gap-4">
        <StatusBadge tone={tone} className="font-mono text-[11.5px] min-w-0 flex-1">
          <StatusSquare tone={tone} />
          <span className="truncate">{children}</span>
        </StatusBadge>
        {actions && <div className="flex items-center gap-2 shrink-0">{actions}</div>}
      </div>
    </div>
  );
}

/** The caption above a group of rows (`WHO MAY TALK TO YOUR AGENTS · 2`), with an action at its end. */
export function GroupCaption({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="shrink-0 pt-4 pb-2 flex items-center gap-2">
      <span className="flex-1 text-[10px] uppercase tracking-[0.08em] text-muted-foreground">{children}</span>
      {action}
    </div>
  );
}

/** What does not work, in a box: its square, its title, and the step that fixes it. */
export function StateBlock({ tone, title, actions }: {
  tone: StatusTone;
  title: string;
  actions?: ReactNode;
}) {
  return (
    <div className="shrink-0 py-3">
      <div role={tone === 'error' ? 'alert' : undefined} className="flex items-start gap-3 border border-border bg-secondary px-4 py-3">
        <StatusSquare tone={tone} size={8} className="mt-[5px]" />
        <p className="min-w-0 flex-1 text-[13px] font-semibold text-foreground">{title}</p>
        {actions && <div className="flex items-center gap-2 shrink-0">{actions}</div>}
      </div>
    </div>
  );
}
