'use client';

import type { ReactNode } from 'react';
import { useDisabledReason, type DisabledReason } from './Tooltip';

export interface SegmentedOption<T extends string = string> {
  value: T;
  label: ReactNode;
  /** Native tooltip - use it for the long form of a short label. */
  title?: string;
  disabled?: boolean;
  /** Why it cannot be chosen, said in a tooltip (ui/Tooltip). */
  disabledReason?: DisabledReason;
}

function Segment<T extends string>({ option, active, size, tab, onChange }: {
  option: SegmentedOption<T>;
  active: boolean;
  size: 'sm' | 'md';
  tab: boolean;
  onChange: (value: T) => void;
}) {
  const { control, tip } = useDisabledReason<HTMLButtonElement, { title?: string; disabled?: boolean; onClick: () => void }>(
    { title: option.title, disabled: option.disabled, onClick: () => onChange(option.value) }, option.disabledReason,
  );
  return (
    <>
      <button
        type="button"
        role={tab ? 'tab' : 'radio'}
        {...(tab ? { 'aria-selected': active } : { 'aria-checked': active })}
        className={`inline-flex items-center justify-center ${size === 'md' ? 'h-10' : 'h-9'} px-3.5 text-[14.5px] transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed aria-disabled:opacity-40 aria-disabled:cursor-not-allowed ${
          active
            ? 'bg-accent-dim text-accent-ink'
            : 'text-muted-foreground hover:text-foreground hover:bg-secondary'
        }`}
        {...control}
      >
        {option.label}
      </button>
      {tip}
    </>
  );
}

/**
 * A row of choices - Hermes/Local, Manual|Auto|Bypass, the effort ladder,
 * Dark|Light|System.
 *
 * Direction B (row 8 of `C · The pieces, every state`, design/b/components.pen):
 * the options are words 2px apart, with no outline; the chosen one is the
 * accent's tint with its ink, as a chosen tab or filter is (29-A), a box and
 * never a rule.
 */
export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  className = '',
  size = 'sm',
  tabs = false,
}: {
  options: readonly SegmentedOption<T>[];
  value: T;
  onChange: (value: T) => void;
  ariaLabel?: string;
  className?: string;
  /** 36px (default) or the 40px used for a header-level switch, e.g. One agent | A team. */
  size?: 'sm' | 'md';
  /** Each option shows a part of the page: tabs, to who cannot see them. */
  tabs?: boolean;
}) {
  return (
    <div role={tabs ? 'tablist' : 'radiogroup'} aria-label={ariaLabel} className={`inline-flex items-center gap-0.5 ${className}`}>
      {options.map((option) => (
        <Segment key={option.value} option={option} active={option.value === value} size={size} tab={tabs} onChange={onChange} />
      ))}
    </div>
  );
}
