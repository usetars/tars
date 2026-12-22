'use client';

import { useEffect, useId, useRef, useState } from 'react';
import type { HTMLAttributes, MouseEvent, FocusEvent, ReactNode } from 'react';
import { FloatingPanel } from './FloatingPanel';

/** How long the pointer rests on a control before its reason shows; keyboard focus shows it at once. */
const HOVER_MS = 500;

/** Why a control is greyed, in one short sentence. Nothing means it is not. */
export type DisabledReason = string | null | false | undefined;

type Greyable<E extends HTMLElement> = HTMLAttributes<E> & { disabled?: boolean };

/**
 * What a control greyed with a reason hands its element, and the tooltip that says the reason (row 21 of `C · More
 * pieces, every state`, design/b/components.pen): on hover and on keyboard focus, never under the control and never in
 * the native title, which only a mouse can read.
 *
 * It is `aria-disabled`, not `disabled`: a natively disabled control is out of the Tab order and hears no pointer, so
 * nobody could reach its reason. The press is swallowed here instead, a form's Enter included. A screen reader reads
 * the reason from the hidden sentence, there whether the tooltip shows or not. Without a reason the props come back
 * as they were, a plain `disabled` with them.
 */
export function useDisabledReason<E extends HTMLElement, P extends Greyable<E>>(props: P, reason: DisabledReason): { control: P; tip: ReactNode } {
  const [shown, setShown] = useState(false);
  const anchor = useRef<HTMLElement | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const id = useId();

  // A reason that goes while it shows closes with it, so it does not come back open.
  if (!reason && shown) setShown(false);

  useEffect(() => () => clearTimeout(timer.current), [reason]);

  useEffect(() => {
    if (!shown) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setShown(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [shown]);

  if (!reason) return { control: props, tip: null };

  const hide = () => { clearTimeout(timer.current); setShown(false); };
  const control: P = {
    ...props,
    disabled: undefined,
    title: undefined,
    'aria-disabled': true,
    'aria-describedby': [props['aria-describedby'], id].filter(Boolean).join(' '),
    onClick: (e: MouseEvent<E>) => { e.preventDefault(); e.stopPropagation(); },
    onMouseEnter: (e: MouseEvent<E>) => {
      props.onMouseEnter?.(e);
      anchor.current = e.currentTarget;
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setShown(true), HOVER_MS);
    },
    onMouseLeave: (e: MouseEvent<E>) => { props.onMouseLeave?.(e); hide(); },
    onFocus: (e: FocusEvent<E>) => {
      props.onFocus?.(e);
      if (!e.currentTarget.matches(':focus-visible')) return;
      anchor.current = e.currentTarget;
      setShown(true);
    },
    onBlur: (e: FocusEvent<E>) => { props.onBlur?.(e); hide(); },
  };
  return {
    control,
    tip: (
      <>
        <span id={id} hidden>{reason}</span>
        {shown && (
          <FloatingPanel
            anchor={anchor}
            drop="up"
            gap={8}
            fitAnchor={false}
            role="tooltip"
            onLeave={hide}
            className="w-max max-w-[260px] px-2.5 py-1.5 border border-border-accent bg-secondary text-[12.5px] leading-[1.4] text-foreground pointer-events-none transition-opacity duration-[120ms] motion-reduce:transition-none"
          >
            {reason}
          </FloatingPanel>
        )}
      </>
    ),
  };
}
