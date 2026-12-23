'use client';

import { useRef, useState } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import { Menu } from '@/components/ui';

/** One filter of the board (9.30 of design/b/kanban.pen): several values at once, none of them being any. */
export function FilterMenu<T extends string>({ label, options, chosen, onChange }: {
  label: string;
  options: ReadonlyArray<{ value: T; label: string; count: number }>;
  chosen: readonly T[];
  onChange: (chosen: T[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const words = options.filter(option => chosen.includes(option.value)).map(option => option.label).join(', ') || 'Any';
  return (
    <>
      <button
        ref={button}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(was => !was)}
        className={`h-8 max-w-[320px] px-2.5 flex items-center gap-1.5 border border-border text-[13px] text-foreground cursor-pointer transition-colors ${open ? 'bg-bg-tertiary' : 'hover:bg-secondary'}`}
      >
        <span className="text-text-muted">{label}</span>{' '}
        <span className="truncate">{words}</span>
        <ChevronDown aria-hidden className={`w-[13px] h-[13px] shrink-0 text-text-muted transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <Menu anchor={button} label={label} width={240} onClose={() => setOpen(false)}>
          <p aria-hidden className="shrink-0 h-7 px-3 flex items-end text-[12px] text-text-muted">{label}</p>
          {options.map(({ value, label: word, count }) => {
            const on = chosen.includes(value);
            return (
              <button
                key={value}
                type="button"
                role="menuitemcheckbox"
                aria-checked={on}
                onClick={() => onChange(on ? chosen.filter(one => one !== value) : [...chosen, value])}
                className="w-full h-10 shrink-0 px-3 flex items-center gap-2.5 text-left text-[14px] text-foreground cursor-pointer transition-colors hover:bg-secondary focus-visible:bg-secondary focus-visible:-outline-offset-2"
              >
                <span aria-hidden className={`w-4 h-4 shrink-0 flex items-center justify-center ${on ? 'bg-primary text-primary-foreground' : 'border border-border-accent'}`}>
                  {on && <Check className="w-3 h-3" />}
                </span>
                <span className="flex-1 min-w-0 truncate">{word}</span>{' '}
                <span className="shrink-0 font-mono text-[12px] text-text-muted">{count}</span>
              </button>
            );
          })}
        </Menu>
      )}
    </>
  );
}
