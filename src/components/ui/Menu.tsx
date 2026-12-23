'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ButtonHTMLAttributes, KeyboardEvent, ReactNode, RefObject } from 'react';
import { Check, ChevronRight } from 'lucide-react';
import { CLEAR_OF_BAR, FloatingPanel } from './FloatingPanel';
import { useDisabledReason, type DisabledReason } from './Tooltip';

/** The box of a menu, on the surface in the strong line, its rows against each other. */
export const menuBoxClass = 'p-1 bg-card border border-border-accent flex flex-col overflow-y-auto';

/**
 * A menu of actions, opened from a button: a frame of `MenuItem` rows drawn over the page. The arrows, Home, End, Tab
 * and Escape are FloatingPanel's; a row's own key presses it, and the start of a word goes to its row. A press anywhere
 * but in it or on its anchor closes it. Danger comes last. A value picked in a form is `Dropdown`'s, a model
 * `MenuPicker`'s. (Rows 15 and 22 of design/b/components.pen.)
 */
export function Menu({ anchor, opener, label, onClose, drop, align, gap, beside, width = 200, children }: {
  anchor: RefObject<HTMLElement | null>;
  /** The button that opens it, when it is not the anchor nor the first one in it. */
  opener?: RefObject<HTMLElement | null>;
  /** What the menu is of, for a screen reader. */
  label: string;
  onClose: () => void;
  drop?: 'down' | 'up';
  align?: 'left' | 'right';
  gap?: number;
  /** At the right of its button, clear of the bar that holds it (the folded sidebar). */
  beside?: boolean;
  /** At least; a long row widens it to 280. */
  width?: number;
  children: ReactNode;
}) {
  const panel = useRef<HTMLDivElement | null>(null);
  const close = useRef(onClose);
  useLayoutEffect(() => { close.current = onClose; });
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const target = e.target as Element;
      // A SubMenu is drawn outside its menu's box, and is in it all the same.
      if (target.closest('[role="menu"]')?.querySelector('[data-submenu]')) return;
      if (!panel.current?.contains(target) && !anchor.current?.contains(target)) close.current();
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [anchor]);
  return (
    <FloatingPanel
      anchor={anchor}
      opener={opener}
      panelRef={panel}
      drop={drop}
      align={align}
      gap={gap}
      beside={beside}
      over={CLEAR_OF_BAR}
      fitAnchor={false}
      minWidth={width}
      takeFocus
      onLeave={onClose}
      role="menu"
      ariaLabel={label}
      className={`max-w-[280px] ${menuBoxClass}`}
    >
      {children}
    </FloatingPanel>
  );
}

/** What a keyboard calls the key a row shows, where the glyph is not its name. */
const KEY_NAMES: Record<string, string> = { '⌫': 'Backspace Delete' };

export interface MenuItemProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'role' | 'type' | 'className'> {
  icon?: ReactNode;
  /** The key that presses the row while its menu is open, drawn at its right: a letter, or ⌫. */
  keyHint?: string;
  /** For a menu that chooses one value: whether it is this one. Left out, the row is an action. */
  checked?: boolean;
  /** Its action destroys something: the error colour, and the last row. */
  danger?: boolean;
  disabledReason?: DisabledReason;
  /** A count or a mark at its right. */
  trailing?: ReactNode;
  children: ReactNode;
}

export function MenuItem({ icon, keyHint, checked, danger = false, disabledReason, trailing, children, ...rest }: MenuItemProps) {
  const { control, tip } = useDisabledReason<HTMLButtonElement, typeof rest>(rest, disabledReason);
  const ink = checked || rest['aria-expanded'] ? 'bg-accent-dim text-accent-ink' : `hover:bg-secondary focus-visible:bg-secondary ${danger ? 'text-danger' : 'text-foreground'}`;
  return (
    <>
      <button
        type="button"
        role={checked === undefined ? 'menuitem' : 'menuitemradio'}
        aria-checked={checked}
        aria-keyshortcuts={keyHint && (KEY_NAMES[keyHint] ?? keyHint)}
        className={`w-full h-8 shrink-0 px-2.5 flex items-center gap-2 text-left text-[13px] cursor-pointer transition-colors focus-visible:-outline-offset-2 aria-disabled:opacity-40 aria-disabled:cursor-not-allowed ${ink}`}
        {...control}
      >
        {icon}
        <span className="flex-1 min-w-0 truncate">{children}</span>
        {trailing}
        {keyHint && <span aria-hidden className="shrink-0 font-mono text-[11.5px] text-text-muted">{keyHint}</span>}
        {checked && <Check aria-hidden className="w-3.5 h-3.5 shrink-0" />}
      </button>
      {tip}
    </>
  );
}

/** How long the mouse rests on another row before a submenu closes. */
const LEAVE_MS = 250;

/**
 * A row whose choices open beside it (4.04 of design/b/shell-home.pen), in the row's tint while they are open. A press,
 * its key or the right arrow opens them; the left arrow and Escape come back to the row; another row reached closes them.
 */
export function SubMenu({ icon, keyHint, word, label, width = 230, children }: {
  icon?: ReactNode;
  keyHint?: string;
  /** The row's own word. */
  word: string;
  /** What the choices are of, for a screen reader. */
  label: string;
  width?: number;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const row = useRef<HTMLDivElement | null>(null);
  const panel = useRef<HTMLDivElement | null>(null);
  const late = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => {
    const menu = row.current?.closest('[role="menu"]');
    if (!open || !menu) return;
    const elsewhere = (e: Event) => {
      const at = (e.target as Element).closest('button');
      return !!at && !row.current?.contains(at);
    };
    // The mouse crosses the row below on its way to the last choice: it has to stay there.
    const onOver = (e: Event) => {
      clearTimeout(late.current);
      if (elsewhere(e)) late.current = setTimeout(() => setOpen(false), LEAVE_MS);
    };
    const onFocus = (e: Event) => { if (elsewhere(e)) setOpen(false); };
    menu.addEventListener('pointerover', onOver);
    menu.addEventListener('focusin', onFocus);
    return () => {
      clearTimeout(late.current);
      menu.removeEventListener('pointerover', onOver);
      menu.removeEventListener('focusin', onFocus);
    };
  }, [open]);
  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key !== 'ArrowRight') return;
    e.preventDefault();
    // Pressed from the keyboard, the choices take the focus; opened before with the mouse, they are given it.
    if (open) panel.current?.querySelector('button')?.focus();
    else e.currentTarget.click();
  };
  return (
    <div ref={row} className="shrink-0">
      <MenuItem
        icon={icon}
        keyHint={keyHint}
        aria-haspopup="menu"
        aria-expanded={open}
        trailing={<ChevronRight aria-hidden className={`w-3.5 h-3.5 shrink-0 ${open ? '' : 'text-text-muted'}`} />}
        onClick={() => setOpen(true)}
        onKeyDown={onKeyDown}
      >
        {word}
      </MenuItem>
      {open && (
        <FloatingPanel
          anchor={row}
          panelRef={panel}
          beside
          fitAnchor={false}
          minWidth={width}
          takeFocus
          onLeave={() => setOpen(false)}
          role="menu"
          ariaLabel={label}
          className={`max-w-[280px] ${menuBoxClass}`}
        >
          <div
            data-submenu
            role="none"
            className="contents"
            onPointerOver={() => clearTimeout(late.current)}
            onKeyDown={e => { if (e.key === 'ArrowLeft') { e.preventDefault(); setOpen(false); } }}
          >
            {children}
          </div>
        </FloatingPanel>
      )}
    </div>
  );
}

/** The hairline between two groups of rows. */
export function MenuRule() {
  return <div aria-hidden className="px-2.5 py-1 shrink-0"><div className="h-px bg-border" /></div>;
}
