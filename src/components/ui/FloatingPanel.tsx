'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode, RefObject } from 'react';
import { createPortal } from 'react-dom';
import { typeaheadIndex } from '@/lib/menu-typeahead';

/** The least room kept between the panel and the window's edge. */
const EDGE = 8;
/** How far a panel beside its control comes over it. */
const OVER = 12;
/** `over` for what is named or opened from a bar of icons: clear of the bar's edge (4.92 of design/b/shell-home.pen). */
export const CLEAR_OF_BAR = -24;
/** Letters typed in a menu closer than this are one word. */
const WORD_MS = 500;

type Side = 'down' | 'up';
type Place = { side: Side; style: CSSProperties };

const sameStyle = (a: CSSProperties, b: CSSProperties) => {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof CSSProperties>;
  for (const k of keys) if (a[k] !== b[k]) return false;
  return true;
};

/**
 * Whether the last click was the mouse's. A button pressed from the keyboard, or by a screen reader, clicks too, with a
 * `detail` of 0. Nothing on the page tells them apart once the menu is open: in a Dashboard panel both kinds have just
 * given the focus to the terminal. Read in the capture phase, so before the click opens anything.
 */
let clickedByMouse = false;
if (typeof window !== 'undefined') window.addEventListener('click', (e) => { clickedByMouse = e.detail > 0; }, true);

/**
 * The keyboard of a menu (`takeFocus`). Drawn at the end of the body, it is no longer next to its button for Tab: opened
 * from the keyboard, the focus goes to its first button. Opened with the mouse, the focus stays where the click left it:
 * a Dashboard panel's terminal, where the next letters go on reaching the agent and no space presses a button of the
 * menu, or else the button, from which Tab and the arrows go in. The focus goes back to the button that opened it when
 * it closes, unless something else has it. That button is `opener`, or the anchor, or the first one in the anchor. Up,
 * Down, Home and End move in it, Tab past either end closes it and goes on from its button, and Escape closes it alone,
 * never the dialog or the fullscreen around it. A key typed elsewhere (a terminal) is left be.
 *
 * In a `role="menu"` (ui/Menu), a letter is a row's: the one that shows it as its key (`aria-keyshortcuts`) is pressed,
 * else the focus goes to the next row whose word starts with what was typed.
 */

function useMenuKeys(on: boolean, box: RefObject<HTMLElement | null>, from: RefObject<HTMLElement | null>, leave: RefObject<() => void>) {
  useEffect(() => {
    const panel = box.current;
    if (!on || !panel) return;
    const opener = from.current?.matches('button') ? from.current : from.current?.querySelector('button');
    if (!clickedByMouse) panel.querySelector<HTMLElement>('button:not(:disabled)')?.focus({ preventScroll: true });
    const typed = { text: '', at: 0 };
    const onKey = (e: KeyboardEvent) => {
      const at = document.activeElement as HTMLElement | null;
      if (at !== document.body && at !== opener && !panel.contains(at)) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        leave.current();
        return;
      }
      const stops = Array.from(panel.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled)'));
      const i = at ? stops.indexOf(at) : -1;
      if (e.key === 'Tab') {
        if (at === opener && !e.shiftKey && stops.length > 0) {
          e.preventDefault();
          stops[0].focus();
          return;
        }
        if (i < 0 || i !== (e.shiftKey ? 0 : stops.length - 1)) return;
        // Forward, the browser goes on from the button to what follows it.
        opener?.focus();
        if (e.shiftKey) e.preventDefault();
        leave.current();
        return;
      }
      if (at?.tagName === 'INPUT') return;
      const last = stops.length - 1;
      const moves: Record<string, number | undefined> = { ArrowDown: i < last ? i + 1 : 0, ArrowUp: i > 0 ? i - 1 : last, Home: 0, End: last };
      let to = moves[e.key];
      if (to === undefined && panel.getAttribute('role') === 'menu' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.repeat) {
        const word = e.timeStamp - typed.at < WORD_MS ? typed.text : '';
        const key = e.key.length === 1 ? e.key.toUpperCase() : e.key;
        const own = word ? undefined : stops.find(row => row.getAttribute('aria-keyshortcuts')?.split(' ').includes(key));
        if (own) {
          // Prevented, or the letter lands in the field the row opens.
          e.preventDefault();
          own.click();
          return;
        }
        if (e.key.length !== 1 || (e.key === ' ' && !word)) return;
        typed.text = word + e.key;
        typed.at = e.timeStamp;
        e.preventDefault();
        to = typeaheadIndex(stops.map(row => row.textContent ?? ''), i, typed.text);
      }
      if (to === undefined) return;
      e.preventDefault();
      stops[to]?.focus();
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      const at = document.activeElement;
      if (at === document.body || panel.contains(at)) opener?.focus({ preventScroll: true });
    };
  }, [on, box, from, leave]);
}

/**
 * The panel of a picker, drawn over the page rather than inside it.
 *
 * Portalled at a fixed position: into the dialog that holds its control, when one does (a modal dialog's list stays
 * in it, for a screen reader and for Tab), else into the body. A panel absolutely placed inside its control's box is part of whatever
 * scrolls around that box: opened in a Settings page or a dialog, it made that page or dialog taller, a scrollbar
 * came, and the window behind seemed to grow with the menu (the owner's words of 18 December: « pourquoi le menu
 * déroulant augmente la taille de la fenêtre derrière »). Here nothing behind it moves.
 *
 * It opens on the side it is asked to (`drop`), unless the panel does not fit there and fits better on the other: the
 * side is chosen once, when it opens, so it never jumps while a filter shortens the list. It is as wide as its control
 * at least, kept inside the window, and as tall as the room on its side at most (`cap` lowers that). It follows its
 * control when a box that holds the control scrolls, and calls `onLeave` once the control has left that box's view.
 *
 * Keyboard and pointer events still reach the component that renders it (React carries them through the portal), so
 * a picker keeps its key handling on its own box; its outside-click test must also look inside `panelRef`. A menu of
 * buttons, with no key handling of its own, asks for `takeFocus`.
 */
export function FloatingPanel({
  anchor,
  panelRef,
  drop = 'down',
  align = 'left',
  gap = 4,
  fitAnchor = true,
  minWidth = 0,
  cap,
  beside = false,
  over = OVER,
  takeFocus = false,
  opener,
  onLeave,
  className = '',
  role,
  ariaLabel,
  children,
}: {
  anchor: RefObject<HTMLElement | null>;
  panelRef?: RefObject<HTMLDivElement | null>;
  drop?: Side;
  align?: 'left' | 'right';
  /** Between the control and the panel. */
  gap?: number;
  /** At least as wide as its control (a form's picker); false for a menu that keeps its own width. */
  fitAnchor?: boolean;
  /** The panel's width at least, when its frame draws it wider than its control. Never a min-w class: this is inline and wins. */
  minWidth?: number;
  /** The panel's height at most, when the room on its side is larger. */
  cap?: number;
  /** Beside its control, over its end, level with its top: a menu's own choices (SubMenu). On its other side without room. */
  beside?: boolean;
  /** With beside, how far it comes over its control; below zero, the gap it keeps from it. */
  over?: number;
  /** Opened from the keyboard, the focus goes in the panel, and back when it closes (useMenuKeys); false for a list whose trigger keeps it. */
  takeFocus?: boolean;
  /** With takeFocus, the button that opens it, when it is not the anchor nor in it. */
  opener?: RefObject<HTMLElement | null>;
  onLeave: () => void;
  className?: string;
  role?: string;
  ariaLabel?: string;
  children: ReactNode;
}) {
  const box = useRef<HTMLDivElement | null>(null);
  const side = useRef<Side | null>(null);
  const [place, setPlace] = useState<Place | null>(null);
  /** Where it is drawn: the nearest dialog around its control, or the body. */
  const [host, setHost] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    setHost(anchor.current?.closest<HTMLElement>('[role="dialog"]') ?? document.body);
  }, [anchor]);
  // The listeners call the current one: callers pass a new one every render.
  const leave = useRef(onLeave);
  useLayoutEffect(() => { leave.current = onLeave; });
  useMenuKeys(takeFocus && place !== null, box, opener ?? anchor, leave);

  const attach = useCallback((el: HTMLDivElement | null) => {
    box.current = el;
    if (panelRef) panelRef.current = el;
  }, [panelRef]);

  const measure = useCallback(() => {
    const control = anchor.current;
    const panel = box.current;
    if (!control || !panel) return;
    const r = control.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const below = vh - r.bottom - gap - EDGE;
    const above = r.top - gap - EDGE;
    // The first measure sees the panel at its own height, before any limit: the side is chosen from it, once.
    if (beside) side.current = 'down';
    if (!side.current) {
      const h = panel.offsetHeight;
      side.current = drop === 'up'
        ? (h > above && below > above ? 'down' : 'up')
        : (h > below && above > below ? 'up' : 'down');
    }
    const s = side.current;
    // Its containing block: the window, or a dialog with a transform (DialogShell is centred by one), whose corner is
    // then the panel's 0, 0. Read from where the panel is against where its style put it.
    const now = panel.getBoundingClientRect();
    const ox = now.left - (parseFloat(panel.style.left) || 0);
    const oy = now.top - (parseFloat(panel.style.top) || 0);
    const least = Math.max(fitAnchor ? r.width : 0, minWidth);
    // Its width once `least` applies: min-width wins over the content and over the max-width class.
    const width = Math.max(panel.offsetWidth, least);
    const after = r.right - over;
    const wanted = beside ? (after + width + EDGE <= vw ? after : r.left + over - width) : align === 'right' ? r.right - width : r.left;
    const left = Math.max(EDGE, Math.min(wanted, vw - width - EDGE));
    const room = Math.max(0, beside ? vh - 2 * EDGE : s === 'up' ? above : below);
    const maxHeight = cap === undefined ? room : Math.min(cap, room);
    // Upward, its foot on the control: placed by its height, measured again whenever that height changes.
    const height = Math.min(panel.offsetHeight, maxHeight);
    const top = beside ? Math.max(EDGE, Math.min(r.top, vh - EDGE - height)) : s === 'up' ? r.top - gap - height : r.bottom + gap;
    const style: CSSProperties = { left: left - ox, top: top - oy, minWidth: least, maxHeight };
    setPlace(prev => (prev && prev.side === s && sameStyle(prev.style, style) ? prev : { side: s, style }));
  }, [anchor, drop, align, gap, fitAnchor, minWidth, cap, beside, over]);

  // Placed before the first paint: the panel is drawn hidden at the corner, measured, then shown where it goes.
  // Hidden by opacity, never visibility: the global transition on controls would animate inherited visibility,
  // leaving its buttons hidden for 150 ms while the panel itself already reads visible.
  useLayoutEffect(() => { measure(); }, [measure, host]);

  useLayoutEffect(() => {
    const panel = box.current;
    // A filter that shortens the list, or rows that widen it: placed again (the side stays).
    const resized = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => measure());
    if (panel) resized?.observe(panel);
    const onScroll = (e: Event) => {
      const control = anchor.current;
      const target = e.target;
      if (!control || (target instanceof Node && box.current?.contains(target))) return;
      const holder = target === document ? document.documentElement : target instanceof Element ? target : null;
      if (!holder?.contains(control)) return;
      const r = control.getBoundingClientRect();
      const view = holder === document.documentElement ? { top: 0, bottom: window.innerHeight } : holder.getBoundingClientRect();
      if (r.bottom <= view.top || r.top >= view.bottom) leave.current();
      else measure();
    };
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      resized?.disconnect();
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [anchor, measure, host]);

  if (!host) return null;
  return createPortal(
    <div
      ref={attach}
      role={role}
      aria-label={ariaLabel}
      data-side={place?.side}
      className={`fixed z-[90] ${className}`}
      style={place ? place.style : { top: 0, left: 0, opacity: 0, pointerEvents: 'none' }}
    >
      {children}
    </div>,
    host,
  );
}
