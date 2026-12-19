'use client';

import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode, RefObject } from 'react';
import { createPortal } from 'react-dom';

/** The least room kept between the panel and the window's edge. */
const EDGE = 8;

type Side = 'down' | 'up';
type Place = { side: Side; style: CSSProperties };

const sameStyle = (a: CSSProperties, b: CSSProperties) => {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof CSSProperties>;
  for (const k of keys) if (a[k] !== b[k]) return false;
  return true;
};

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
 * a picker keeps its key handling on its own box; its outside-click test must also look inside `panelRef`.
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
  /** The panel's width at least, when its frame draws it wider than its control. */
  minWidth?: number;
  /** The panel's height at most, when the room on its side is larger. */
  cap?: number;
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
    const wanted = align === 'right' ? r.right - width : r.left;
    const left = Math.max(EDGE, Math.min(wanted, vw - width - EDGE));
    const room = Math.max(0, s === 'up' ? above : below);
    const maxHeight = cap === undefined ? room : Math.min(cap, room);
    // Upward, its foot on the control: placed by its height, measured again whenever that height changes.
    const top = s === 'up' ? r.top - gap - Math.min(panel.offsetHeight, maxHeight) : r.bottom + gap;
    const style: CSSProperties = { left: left - ox, top: top - oy, minWidth: least, maxHeight };
    setPlace(prev => (prev && prev.side === s && sameStyle(prev.style, style) ? prev : { side: s, style }));
  }, [anchor, drop, align, gap, fitAnchor, minWidth, cap]);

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
