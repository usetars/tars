'use client';

import { useEffect, type ReactNode } from 'react';
import { X } from 'lucide-react';

/** The cross at the top right of a panel or a dialog, beside Escape. */
export function CloseButton({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" aria-label="Close" onClick={onClick} className="w-8 h-8 shrink-0 flex items-center justify-center border border-border-accent text-text-secondary hover:text-foreground hover:bg-secondary transition-colors cursor-pointer">
      <X aria-hidden className="w-4 h-4" />
    </button>
  );
}

/** What is over the page and takes Escape for itself. */
const OVER = '[role="dialog"], [role="menu"]';

/**
 * The detail of a row or a card, at the right and over the page, which stays as it is behind (10.13 of schedules.pen, 9.05
 * of kanban.pen). Escape closes it, unless something is open over it.
 */
export function SidePanel({ label, onClose, className, children }: {
  label: string;
  onClose: () => void;
  /** Its width, its padding at the sides and the air between its parts. */
  className: string;
  children: ReactNode;
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector(OVER)) return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <aside
      data-side-panel
      aria-label={label}
      className={`window-no-drag fixed z-30 right-0 bottom-0 top-[var(--band,0px)] max-[899px]:w-full bg-card border-l border-border-accent flex flex-col pb-6 pt-[max(2rem,calc(env(titlebar-area-height,0px)+0.5rem))] overflow-y-auto motion-safe:animate-[detail-in_160ms_ease-out] ${className}`}
    >
      {children}
    </aside>
  );
}
