'use client';

import { useRef, useState, type RefObject } from 'react';
import type { LucideIcon } from 'lucide-react';
import { ChevronDown } from 'lucide-react';
import { Label, Menu, MenuItem } from '@/components/ui';

/** Those of one kind something can be given to: Hermes's profiles, and Tars's agents the day they can take it. */
export interface GivenToGroup {
  /** Its heading; empty for a choice that stands alone. */
  label: string;
  icon: LucideIcon;
  options: Array<{ value: string; label: string }>;
}

/** Who to give it to, by kind (10.28 of schedules.pen, 9.48 of kanban.pen). A group with nobody in it is not drawn, its heading neither. */
export function GivenToMenu({ anchor, label, value, groups, onChoose, onClose }: {
  anchor: RefObject<HTMLElement | null>;
  label: string;
  value: string;
  groups: readonly GivenToGroup[];
  onChoose: (value: string) => void;
  onClose: () => void;
}) {
  return (
    <Menu anchor={anchor} label={label} width={242} onClose={onClose}>
      {groups.filter(group => group.options.length > 0).map(({ label: heading, icon: Icon, options }) => (
        <div key={heading} role="group" aria-label={heading || undefined} className="contents">
          {heading && <p aria-hidden className="shrink-0 h-7 px-2.5 flex items-center text-[12px] text-text-muted">{heading}</p>}
          {options.map(option => (
            <MenuItem
              key={option.value}
              icon={<Icon aria-hidden className="w-[15px] h-[15px] shrink-0" />}
              checked={option.value === value}
              onClick={() => { onChoose(option.value); onClose(); }}
            >
              {option.label}
            </MenuItem>
          ))}
        </div>
      ))}
    </Menu>
  );
}

/** Who runs a schedule, in the dialog that makes it (10.11 of design/b/schedules.pen). */
export function GivenTo({ value, groups, onChange }: { value: string; groups: readonly GivenToGroup[]; onChange: (value: string) => void }) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLDivElement>(null);
  const options = groups.flatMap(group => group.options);
  const chosen = options.find(option => option.value === value)?.label ?? value;
  return (
    <div ref={anchor}>
      <Label>Given to</Label>
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Given to: ${chosen}`}
        disabled={options.length === 0}
        onClick={() => setOpen(was => !was)}
        className={`w-full h-10 px-3.5 flex items-center justify-between gap-2 text-[15px] text-foreground transition-colors focus-visible:outline-none disabled:opacity-40 disabled:cursor-not-allowed ${
          open ? 'border-b-2 border-primary' : 'border-b pb-px border-field focus-visible:border-b-2 focus-visible:pb-0 focus-visible:border-primary'
        }`}
      >
        <span className="truncate">{chosen}</span>
        <ChevronDown aria-hidden className={`w-4 h-4 text-muted-foreground shrink-0 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <GivenToMenu anchor={anchor} label="Given to" value={value} groups={groups} onChoose={onChange} onClose={() => setOpen(false)} />
      )}
    </div>
  );
}
