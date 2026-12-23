'use client';

import { useRef, useState } from 'react';
import type { LucideIcon } from 'lucide-react';
import { ChevronDown } from 'lucide-react';
import { Label, Menu, MenuItem } from '@/components/ui';

/** Those of one kind a schedule can be given to: Hermes's profiles, and Tars's agents the day they can take one. */
export interface GivenToGroup {
  label: string;
  icon: LucideIcon;
  options: Array<{ value: string; label: string; detail?: string }>;
}

/**
 * Who runs a schedule, in the dialog that makes it (10.11 and 10.28 of design/b/schedules.pen). A group with nobody in it
 * is not drawn, its heading neither.
 */
export function GivenTo({ value, groups, onChange }: { value: string; groups: readonly GivenToGroup[]; onChange: (value: string) => void }) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLDivElement>(null);
  const shown = groups.filter(group => group.options.length > 0);
  const chosen = shown.flatMap(group => group.options).find(option => option.value === value)?.label ?? value;
  return (
    <div ref={anchor}>
      <Label>Given to</Label>
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Given to: ${chosen}`}
        disabled={shown.length === 0}
        onClick={() => setOpen(was => !was)}
        className={`w-full h-10 px-3.5 flex items-center justify-between gap-2 text-[15px] text-foreground transition-colors focus-visible:outline-none disabled:opacity-40 disabled:cursor-not-allowed ${
          open ? 'border-b-2 border-primary' : 'border-b pb-px border-field focus-visible:border-b-2 focus-visible:pb-0 focus-visible:border-primary'
        }`}
      >
        <span className="truncate">{chosen}</span>
        <ChevronDown aria-hidden className={`w-4 h-4 text-muted-foreground shrink-0 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <Menu anchor={anchor} label="Given to" width={242} onClose={() => setOpen(false)}>
          {shown.map(({ label, icon: Icon, options }) => (
            <div key={label} role="group" aria-label={label} className="contents">
              <p aria-hidden className="shrink-0 h-7 px-2.5 flex items-center text-[12px] text-text-muted">{label}</p>
              {options.map(option => (
                <MenuItem
                  key={option.value}
                  icon={<Icon aria-hidden className="w-[15px] h-[15px] shrink-0" />}
                  checked={option.value === value}
                  trailing={option.detail && <span className="shrink-0 text-[12px] text-text-muted">{option.detail}</span>}
                  onClick={() => { onChange(option.value); setOpen(false); }}
                >
                  {option.label}
                </MenuItem>
              ))}
            </div>
          ))}
        </Menu>
      )}
    </div>
  );
}
