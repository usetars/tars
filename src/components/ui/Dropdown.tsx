'use client';

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Check, ChevronDown, Search } from 'lucide-react';
import { filterOptions, initialIndex, stepIndex } from './dropdown-logic';
import { FloatingPanel } from './FloatingPanel';
import { useDisabledReason, type DisabledReason } from './Tooltip';

export interface DropdownOption<T extends string = string> {
  value: T;
  label: string;
  hint?: string;
  /** Ink for `hint`, a status token class, when it reports something that
   *  needs the eye: an account past its threshold. Muted when absent. */
  hintClassName?: string;
  disabled?: boolean;
  /** A rule above this option, between a choice that stands for the rest and
   *  the rest: Automatic, then the accounts. */
  dividerBefore?: boolean;
}

/**
 * Themed replacement for <select>. Native selects render their popup through
 * the OS, so they ignore the app's palette entirely: every model, provider and
 * project picker opened as a stock macOS menu, white-on-light in a dark modal.
 * This renders the list ourselves.
 *
 * Replacing a native control means re-earning what it gave for free, so the
 * panel keeps the keyboard: Up/Down move the highlight, Enter commits, Escape
 * closes without changing anything, Home/End jump the ends, and the highlighted
 * row is scrolled into view. `searchable` adds a filter field for lists too long
 * to scan - the model catalogue runs to fifty entries and the project list grows
 * without bound.
 *
 * The panel opens over the page (FloatingPanel): it never makes the page, the
 * card or the dialog behind it taller.
 */
export function Dropdown<T extends string = string>({
  value,
  options,
  onChange,
  placeholder = 'Select…',
  className = '',
  align = 'left',
  mono = false,
  searchable = false,
  searchPlaceholder = 'filter',
  ariaLabel,
  title,
  size = 'md',
  drop = 'down',
  quiet = false,
  triggerLabel,
  caption,
  footer,
  panelMinWidth,
  disabledReason,
}: {
  value: T | '';
  options: DropdownOption<T>[];
  onChange: (value: T) => void;
  placeholder?: string;
  className?: string;
  align?: 'left' | 'right';
  /** Mono type for the trigger and the options, or `'trigger'` for the trigger
   *  alone: a control that names a value in mono over a menu of words. */
  mono?: boolean | 'trigger';
  /** Show a filter field above the list. Worth it past roughly a dozen options. */
  searchable?: boolean;
  searchPlaceholder?: string;
  ariaLabel?: string;
  /** Native tooltip on the trigger, for a consequence the label cannot hold. */
  title?: string;
  /** 40px (default), or 32 in dense rows, e.g. a team's member grid or the Pager. */
  size?: 'sm' | 'md';
  /** Which way the panel opens first. `up` for a control near the bottom of the
   *  window: the Chat composer sits on the last row of the page. Either way it
   *  opens on the other side when it does not fit on this one and fits better
   *  there. */
  drop?: 'down' | 'up';
  /** Drops the box: text and a chevron, gaining a surface only on hover. For a
   *  picker that describes something rather than acting on it, where a full
   *  bordered control would carry the same weight as the button beside it. */
  quiet?: boolean;
  /** What the trigger says instead of the picked option's label, when the
   *  pick is not the thing to name: an agent pinned to nothing still runs on
   *  an account, and the trigger names that account. */
  triggerLabel?: ReactNode;
  /** A section label at the head of the panel, above the options. */
  caption?: string;
  /** A note at the foot of the panel, under the options, as wide as they are. */
  footer?: ReactNode;
  /** The panel's width at least, when its frame draws it wider than its rows. */
  panelMinWidth?: number;
  /** Why it is greyed, said in a tooltip (ui/Tooltip). Its list then stays shut. */
  disabledReason?: DisabledReason;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(-1);
  const ref = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const current = options.find(o => o.value === value);

  const visible = useMemo(
    () => (searchable ? filterOptions(options, query) : options),
    [options, query, searchable],
  );

  const close = useCallback(() => {
    setOpen(false);
    setQuery('');
    setActiveIndex(-1);
  }, []);

  const commit = useCallback((option: DropdownOption<T>) => {
    if (option.disabled) return;
    onChange(option.value);
    close();
  }, [onChange, close]);

  // Opening starts on the current value, so Up/Down move from where the user is
  // rather than from the top of the list.
  useEffect(() => {
    if (!open) return;
    setActiveIndex(initialIndex(visible, value));
    // The filter is not focused on open. It used to be, which meant clicking a
    // picker put the caret in a search box the user had not asked for: in the
    // Chat composer that reads as being dropped into a field mid-sentence. The
    // trigger keeps focus, arrow keys and Enter still work from it, and typing
    // a filter is a click away for the lists long enough to need one.
    // Only when the panel opens: re-running on `visible` would fight the filter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // Filtering invalidates the highlight, so put it back on the first match.
  useEffect(() => {
    if (!open || query === '') return;
    setActiveIndex(initialIndex(visible, ''));
  }, [query, open, visible]);

  useEffect(() => {
    if (!open) return;
    // The panel is not inside `ref`: it is drawn at the end of the body.
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (ref.current?.contains(t) || panelRef.current?.contains(t)) return;
      close();
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [open, close]);

  // Keep the highlighted row on screen while arrowing through a long list.
  useEffect(() => {
    if (!open || activeIndex < 0) return;
    listRef.current
      ?.querySelector<HTMLElement>(`[data-index="${activeIndex}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, open]);

  function step(direction: 1 | -1) {
    const next = stepIndex(visible, activeIndex, direction);
    if (next >= 0) setActiveIndex(next);
  }

  const { control, tip } = useDisabledReason<HTMLButtonElement, { title?: string; onClick: (e: React.MouseEvent<HTMLButtonElement>) => void }>({
    title,
    onClick: e => {
      // Take the caret out of whatever was focused before opening. The
      // Chat pickers sit inside the composer, so the message box kept
      // focus and typing a filter went into the message instead.
      if (!open) e.currentTarget.focus();
      setOpen(o => !o);
    },
  }, disabledReason);

  function onKeyDown(e: React.KeyboardEvent) {
    if (disabledReason) return;
    if (!open) {
      if (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowDown') {
        e.preventDefault();
        setOpen(true);
      }
      return;
    }
    switch (e.key) {
      case 'Escape':
        e.preventDefault();
        close();
        break;
      case 'ArrowDown':
        e.preventDefault();
        step(1);
        break;
      case 'ArrowUp':
        e.preventDefault();
        step(-1);
        break;
      case 'Home':
        e.preventDefault();
        setActiveIndex(initialIndex(visible, ''));
        break;
      case 'End':
        // Stepping backward from the first row wraps to the last enabled one.
        e.preventDefault();
        setActiveIndex(stepIndex(visible, 0, -1));
        break;
      case 'Enter':
        e.preventDefault();
        if (activeIndex >= 0 && visible[activeIndex]) commit(visible[activeIndex]);
        break;
      // Space types into the filter field, so it can only commit without one.
      case ' ':
        if (searchable) break;
        e.preventDefault();
        if (activeIndex >= 0 && visible[activeIndex]) commit(visible[activeIndex]);
        break;
    }
  }

  return (
    <div ref={ref} className={`relative ${className}`} onKeyDown={onKeyDown}>
      <button
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        {...control}
        className={`w-full flex items-center justify-between gap-2 transition-colors aria-disabled:opacity-40 aria-disabled:cursor-not-allowed ${
          quiet
            ? 'bg-transparent border border-transparent text-muted-foreground hover:text-foreground hover:border-border'
            // The line under a field (ui/Field), 2px in the accent on focus or while the list is open; the pixel of
            // padding is the second one's room, so the words do not move.
            : 'bg-transparent border-0 focus-visible:outline-none text-foreground'
        } ${
          // The control scale (DESIGN.md): 32 small, 40 standard, as ui/Field.
          size === 'sm' ? 'h-8 px-3 text-[13.5px]' : 'h-10 px-3.5 text-[15px]'
        } ${
          open
            ? quiet ? 'border-primary' : 'border-b-2 pb-0 border-primary'
            : quiet ? '' : 'border-b pb-px border-field focus-visible:border-b-2 focus-visible:pb-0 focus-visible:border-primary'
        } ${mono ? 'font-mono' : ''}`}
      >
        <span className={`truncate ${current || quiet ? '' : 'text-muted-foreground'}`}>
          {triggerLabel ?? current?.label ?? placeholder}
        </span>
        <ChevronDown
          className={`${size === 'sm' ? 'w-3.5 h-3.5' : 'w-4 h-4'} text-muted-foreground shrink-0 transition-transform ${open ? 'rotate-180' : ''}`}
        />
      </button>
      {tip}

      {open && !disabledReason && (
        <FloatingPanel
          anchor={ref}
          panelRef={panelRef}
          drop={drop}
          align={align}
          minWidth={panelMinWidth}
          onLeave={close}
          /* Sized by its content, at least as wide as its trigger (minWidth).
             Sized by the trigger alone, the model picker in a team's member
             grid - a 1fr column of a 920px dialog, about 130px - truncated
             every row to a few characters. The cap keeps a long label from
             running off the window; rows still truncate, so one degrades
             gracefully instead of widening the page. A column: when the room
             on its side is short, the list shrinks and scrolls, the filter and
             the footer stay. */
          className="w-max max-w-[min(24rem,calc(100vw-2rem))] flex flex-col bg-card border border-border"
        >
          {searchable && (
            <div className="shrink-0 flex items-center gap-2 h-8 px-2.5 border-b border-border">
              <Search className="w-3 h-3 text-muted-foreground shrink-0" />
              <input
                ref={searchRef}
                value={query}
                onChange={e => setQuery(e.target.value)}
                placeholder={searchPlaceholder}
                className="w-full bg-transparent text-xs text-foreground placeholder:text-muted-foreground outline-none"
              />
            </div>
          )}

          {caption && (
            <p className="shrink-0 h-7 px-3 flex items-center text-[10px] uppercase tracking-[0.08em] text-muted-foreground">{caption}</p>
          )}
          <div ref={listRef} role="listbox" className="max-h-64 min-h-0 overflow-y-auto p-1">
            {visible.length === 0 ? (
              <p className="px-3 py-2 text-xs text-muted-foreground">No match for “{query}”.</p>
            ) : visible.map((o, i) => (
              <Fragment key={o.value}>
              {o.dividerBefore && <div role="separator" className="h-px bg-border" />}
              <button
                data-index={i}
                data-value={o.value}
                role="option"
                aria-selected={o.value === value}
                type="button"
                disabled={o.disabled}
                onMouseEnter={() => setActiveIndex(i)}
                onClick={() => commit(o)}
                className={`w-full h-8 px-2.5 flex items-center gap-2 text-left text-[13px] transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
                  o.value === value
                    ? 'bg-accent-dim text-accent-ink'
                    : i === activeIndex
                      ? 'bg-secondary text-foreground'
                      : 'text-foreground'
                }`}
              >
                <span className={`min-w-0 truncate ${mono === true ? 'font-mono' : ''}`}>{o.label}</span>
                {o.hint && (
                  <span className={`ml-auto shrink-0 text-[10px] ${o.hintClassName ?? 'text-muted-foreground'}`}>{o.hint}</span>
                )}
                {/* The one mark of the current value, as MenuPicker's. */}
                <span className={`w-3.5 h-3.5 shrink-0 flex items-center justify-center ${o.hint ? '' : 'ml-auto'}`}>
                  {o.value === value && <Check className="w-3.5 h-3.5" />}
                </span>
              </button>
              </Fragment>
            ))}
          </div>
          {footer && (
            // As wide as the options, never wider: `w-0 min-w-full` keeps a
            // long note from widening the panel it sits in.
            <p className="shrink-0 w-0 min-w-full px-3 py-2 border-t border-border text-[11px] leading-snug text-muted-foreground">{footer}</p>
          )}
        </FloatingPanel>
      )}
    </div>
  );
}
