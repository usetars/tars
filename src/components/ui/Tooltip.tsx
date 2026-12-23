'use client';

import { useEffect, useId, useRef, useState } from 'react';
import type { HTMLAttributes, MouseEvent, FocusEvent, ReactNode } from 'react';
import { CLEAR_OF_BAR, FloatingPanel } from './FloatingPanel';

/** How long the pointer rests on a control before its tip shows; keyboard focus shows it at once. */
const HOVER_MS = 500;

/** Why a control is greyed, in one short sentence. Nothing means it is not. */
export type DisabledReason = string | null | false | undefined;

type Greyable<E extends HTMLElement> = HTMLAttributes<E> & { disabled?: boolean };

/** Puts away the tip that shows: there is one at a time, the last asked for. */
let putAway: ((shown: false) => void) | null = null;

/** The tip of a control: shown once the pointer has rested on it, at once on keyboard focus, gone with either or Escape. */
function useTip<E extends HTMLElement, P extends Greyable<E>>(props: P, words: ReactNode, beside = false) {
  const [shown, setShown] = useState(false);
  const anchor = useRef<HTMLElement | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  // Words that go while they show close with them, so they do not come back open.
  if (!words && shown) setShown(false);

  // Whether there are words, not which: a name and its keys are new ones at each render, and would call off the wait.
  const said = !!words;
  useEffect(() => () => clearTimeout(timer.current), [said]);

  useEffect(() => {
    if (!shown) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setShown(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [shown]);

  const show = () => {
    if (putAway !== setShown) putAway?.(false);
    putAway = setShown;
    setShown(true);
  };
  const hide = () => { clearTimeout(timer.current); setShown(false); };
  return {
    hide,
    on: {
      onMouseEnter: (e: MouseEvent<E>) => {
        props.onMouseEnter?.(e);
        anchor.current = e.currentTarget;
        clearTimeout(timer.current);
        timer.current = setTimeout(show, HOVER_MS);
      },
      onMouseLeave: (e: MouseEvent<E>) => { props.onMouseLeave?.(e); hide(); },
      onFocus: (e: FocusEvent<E>) => {
        props.onFocus?.(e);
        if (!e.currentTarget.matches(':focus-visible')) return;
        anchor.current = e.currentTarget;
        show();
      },
      onBlur: (e: FocusEvent<E>) => { props.onBlur?.(e); hide(); },
    },
    panel: shown && (
      <FloatingPanel
        anchor={anchor}
        drop="up"
        gap={8}
        beside={beside}
        over={CLEAR_OF_BAR}
        fitAnchor={false}
        role="tooltip"
        onLeave={hide}
        className="w-max max-w-[260px] px-2.5 py-1.5 border border-border-accent bg-secondary text-[12.5px] leading-[1.4] text-foreground [overflow-wrap:anywhere] pointer-events-none transition-opacity duration-[120ms] motion-reduce:transition-none"
      >
        {words}
      </FloatingPanel>
    ),
  };
}

/**
 * The name of a control drawn as an icon alone, said to a screen reader and shown in a tip, with the keys that press it
 * (row 16 of design/b/components.pen). A press puts the tip away. `beside`: at its right, where one above would cover
 * the icon over it (the folded sidebar).
 */
export function useNameTip<E extends HTMLElement, P extends Greyable<E>>(props: P, name: string, keys?: string, beside = false): { control: P; tip: ReactNode } {
  const { on, hide, panel } = useTip<E, P>(props, keys ? <span className="flex gap-2">{name}<span className="font-mono text-[11.5px] leading-[1.5] text-text-muted">{keys}</span></span> : name, beside);
  return { control: { ...props, 'aria-label': name, ...on, onClick: (e: MouseEvent<E>) => { hide(); props.onClick?.(e); } }, tip: panel };
}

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
export function useDisabledReason<E extends HTMLElement, P extends Greyable<E>>(props: P, reason: DisabledReason, beside = false): { control: P; tip: ReactNode } {
  const id = useId();
  const { on, panel } = useTip<E, P>(props, reason, beside);

  if (!reason) return { control: props, tip: null };

  return {
    control: {
      ...props,
      disabled: undefined,
      title: undefined,
      'aria-disabled': true,
      'aria-describedby': [props['aria-describedby'], id].filter(Boolean).join(' '),
      onClick: (e: MouseEvent<E>) => { e.preventDefault(); e.stopPropagation(); },
      ...on,
    },
    tip: (
      <>
        <span id={id} hidden>{reason}</span>
        {panel}
      </>
    ),
  };
}
