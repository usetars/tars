'use client';

import { useState } from 'react';
import { ChevronDown } from 'lucide-react';
import type { InputHTMLAttributes, KeyboardEvent, MouseEvent, SelectHTMLAttributes, TextareaHTMLAttributes, ReactNode } from 'react';
import { useDisabledReason, type DisabledReason } from './Tooltip';

// Direction B: a field is a line under its value, in a token of its own, 3:1
// against whatever it sits on, its value at 15 (rows 11 and 12 of `C · The
// pieces, every state`, design/b/components.pen).
const BASE = 'px-3.5 text-[15px] text-foreground placeholder:text-muted-foreground outline-none transition-colors disabled:opacity-40 disabled:cursor-not-allowed aria-disabled:opacity-40 aria-disabled:cursor-not-allowed';
/**
 * The line under a field: 1px, 2 in the accent on focus. The pixel of padding
 * is the second one's room, so the value does not move when it comes.
 */
const UNDERLINE = 'bg-transparent border-0 border-b pb-px focus:border-b-2 focus:pb-0';
/** A textarea stays a box: its value runs over several lines (row 12). */
const BOX = 'bg-background border';
/** Same 40px as a md Button, so a field and the button beside it share edges. */
const CONTROL_HEIGHT = 'h-10';
/** The 32px row used in dense tables, e.g. a team's member grid. */
const CONTROL_HEIGHT_SM = 'h-8';

/** Fills its column, or the fixed 300px settings control column. One source for both. */
type Width = 'full' | 'control';
const WIDTHS: Record<Width, string> = {
  full: 'w-full',
  control: 'w-[300px]',
};

interface FieldProps {
  width?: Width;
  error?: boolean;
  /**
   * The 32px row used in dense tables, e.g. a team's member grid. Not called
   * `size` - `<input>` already has a native `size` attribute (a number of
   * characters), and intersecting it with a `'sm' | 'md'` union collapses to
   * `never`.
   */
  compact?: boolean;
  /** Why it is greyed, said in a tooltip (ui/Tooltip). It keeps its place in the Tab order and takes no typing. */
  disabledReason?: DisabledReason;
}

/**
 * Read-only reads as read-only (frame XFApe, rows kjeqD and B85KKr): the
 * panel's `surface` fill where a field has none, the value in
 * `text-secondary` and the default cursor. On focus it takes the accent border
 * every field takes, the only sign a field holds the focus (state RKPfa).
 * The text stays selectable. `enabled:` leaves a disabled field alone, which
 * `:read-only` matches too; and not on Select, which `:read-only` always
 * matches.
 */
const READ_ONLY = 'read-only:enabled:bg-card read-only:enabled:text-text-secondary read-only:enabled:cursor-default';

// Five states: default, focus, error, disabled, read-only. Disabled lives in
// BASE because the browser owns it, read-only in READ_ONLY; the other three
// are all border colour.
const border = (error?: boolean) =>
  error ? 'border-danger focus:border-danger' : 'border-field focus:border-primary';

export function Label({ children }: { children: ReactNode }) {
  return <label className="block text-[13.5px] font-medium text-text-secondary mb-2">{children}</label>;
}

/** The caption under a field in its error state. Pair with `error` on the field itself. */
export function FieldError({ children }: { children: ReactNode }) {
  return <p className="mt-1.5 text-[12.5px] text-danger">{children}</p>;
}

/** What stops the typing in a field greyed with a reason, which the browser does not know is disabled. */
const LOCKED = { readOnly: true };

export function Input({ className = '', mono, width = 'full', error, compact, disabledReason, ...rest }: InputHTMLAttributes<HTMLInputElement> & FieldProps & { mono?: boolean }) {
  const { control, tip } = useDisabledReason<HTMLInputElement, typeof rest>(rest, disabledReason);
  return (
    <>
      <input className={`${BASE} ${UNDERLINE} ${disabledReason ? '' : READ_ONLY} ${compact ? CONTROL_HEIGHT_SM : CONTROL_HEIGHT} ${WIDTHS[width]} ${border(error)} ${mono ? 'font-mono' : ''} ${className}`} {...control} {...(disabledReason ? LOCKED : {})} />
      {tip}
    </>
  );
}

/**
 * A secret with a word, not a glyph: the reveal affordance reads `show`/`hide`
 * in muted mono at the right inside edge instead of an eye icon.
 */
export function PasswordInput({ className = '', width = 'full', error, disabled, disabledReason, ...rest }: Omit<InputHTMLAttributes<HTMLInputElement>, 'type'> & FieldProps) {
  const [shown, setShown] = useState(false);
  const { control, tip } = useDisabledReason<HTMLInputElement, typeof rest & { disabled?: boolean }>({ ...rest, disabled }, disabledReason);
  return (
    <span className={`relative block ${WIDTHS[width]} ${className}`}>
      <input
        type={shown ? 'text' : 'password'}
        className={`${BASE} ${UNDERLINE} ${disabledReason ? '' : READ_ONLY} ${CONTROL_HEIGHT} w-full ${border(error)} font-mono pr-14`}
        {...control}
        {...(disabledReason ? LOCKED : {})}
      />
      {tip}
      <button
        type="button"
        onClick={() => setShown((v) => !v)}
        disabled={disabled || !!disabledReason}
        className="absolute right-3 top-1/2 -translate-y-1/2 font-mono text-[11.5px] text-muted-foreground hover:text-foreground disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
      >
        {shown ? 'hide' : 'show'}
      </button>
    </span>
  );
}

/** What keeps a select greyed with a reason on its value: its list opens on a press, and a letter or an arrow picks. */
const SHUT = {
  onMouseDown: (e: MouseEvent<HTMLSelectElement>) => e.preventDefault(),
  onKeyDown: (e: KeyboardEvent<HTMLSelectElement>) => { if (e.key !== 'Tab') e.preventDefault(); },
};

/**
 * The native indicator is a grey square no theme can reach, so it is suppressed
 * and a chevron drawn over the right inside edge. `className` lands on the
 * wrapper - it is the element that carries the field's box in the layout.
 */
export function Select({ className = '', children, width = 'full', error, compact, disabledReason, ...rest }: SelectHTMLAttributes<HTMLSelectElement> & FieldProps) {
  const { control, tip } = useDisabledReason<HTMLSelectElement, typeof rest>(rest, disabledReason);
  return (
    <span className={`relative block ${WIDTHS[width]} ${className}`}>
      <select className={`${BASE} ${UNDERLINE} ${compact ? CONTROL_HEIGHT_SM : CONTROL_HEIGHT} w-full ${border(error)} appearance-none pr-10`} {...control} {...(disabledReason ? SHUT : {})}>{children}</select>
      {tip}
      <ChevronDown className="w-4 h-4 text-muted-foreground absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none" />
    </span>
  );
}

export function Textarea({ className = '', width = 'full', error, disabledReason, ...rest }: TextareaHTMLAttributes<HTMLTextAreaElement> & FieldProps) {
  const { control, tip } = useDisabledReason<HTMLTextAreaElement, typeof rest>(rest, disabledReason);
  return (
    <>
      <textarea className={`${BASE} ${BOX} ${disabledReason ? '' : READ_ONLY} ${WIDTHS[width]} ${border(error)} py-2.5 resize-y ${className}`} {...control} {...(disabledReason ? LOCKED : {})} />
      {tip}
    </>
  );
}
