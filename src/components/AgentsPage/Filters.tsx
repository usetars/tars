'use client';

import { useRef, useState } from 'react';
import { ChevronDown, Search, X } from 'lucide-react';
import { Chip, Menu, MenuItem } from '@/components/ui';
import { AGENT_FILTERS, type AgentFilter } from '@/lib/agents-page';

const SHOWN = AGENT_FILTERS.slice(0, 4);
/** Under 1500 wide they are behind one chip, whose menu holds them (7.35 at 1200). */
const FOLDED = AGENT_FILTERS.slice(4);

const Count = ({ n, on }: { n: number; on: boolean }) => <span className={`font-mono text-[12px] font-normal ${on ? '' : 'text-text-muted'}`}>{n}</span>;

/** The states the Agents page can be narrowed to, each with how many agents it would show. */
export function StateFilters({ value, counts, onChange }: { value: AgentFilter; counts: Record<AgentFilter, number>; onChange: (value: AgentFilter) => void }) {
  const [open, setOpen] = useState(false);
  const more = useRef<HTMLDivElement>(null);
  const folded = FOLDED.find(filter => filter.value === value);
  const chip = ({ value: one, label }: (typeof AGENT_FILTERS)[number], className = '') => (
    <Chip key={one} active={value === one} onClick={() => onChange(value === one ? 'all' : one)} className={`shrink-0 whitespace-nowrap ${className}`}>
      {label}{' '}<Count n={counts[one]} on={value === one} />
    </Chip>
  );
  return (
    <div role="group" aria-label="Show" className="flex gap-1.5">
      {SHOWN.map(filter => chip(filter))}
      {FOLDED.map(filter => chip(filter, 'max-[1499px]:hidden'))}
      <div ref={more} className="shrink-0 min-[1500px]:hidden">
        <button
          type="button"
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={() => setOpen(on => !on)}
          className={`h-10 px-3 inline-flex items-center gap-1.5 whitespace-nowrap border text-[14.5px] transition-colors ${
            folded ? 'border-transparent bg-accent-dim text-accent-ink font-medium' : open ? 'border-border bg-secondary text-foreground' : 'border-border text-muted-foreground hover:text-foreground hover:bg-secondary'
          }`}
        >
          {folded ? <>{folded.label}{' '}<Count n={counts[folded.value]} on /></> : `${FOLDED.length} more`}
          <ChevronDown aria-hidden className="w-3.5 h-3.5" />
        </button>
        {open && (
          <Menu anchor={more} label="More filters" onClose={() => setOpen(false)}>
            {FOLDED.map(filter => (
              <MenuItem
                key={filter.value}
                checked={value === filter.value}
                trailing={<span className="font-mono text-[11.5px] text-text-muted">{counts[filter.value]}</span>}
                onClick={() => { setOpen(false); onChange(value === filter.value ? 'all' : filter.value); }}
              >
                {filter.label}
              </MenuItem>
            ))}
          </Menu>
        )}
      </div>
    </div>
  );
}

/** By name or branch. */
export function NameFilter({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return (
    <label className="w-[280px] max-[1499px]:w-[160px] min-w-0 h-10 px-0.5 flex items-center gap-2.5 border-b border-field focus-within:border-primary transition-colors">
      <Search aria-hidden className="w-4 h-4 shrink-0 text-text-muted" />
      <input
        type="text"
        role="searchbox"
        aria-label="Filter the agents"
        title="By name or branch"
        placeholder="filter by name"
        value={value}
        onChange={event => onChange(event.target.value)}
        onKeyDown={event => {
          if (event.key !== 'Escape' || !value) return;
          event.preventDefault();
          onChange('');
        }}
        className="flex-1 min-w-0 bg-transparent text-[14.5px] text-foreground placeholder:text-text-muted outline-none"
      />
      {value && <button type="button" aria-label="Clear the filter" onClick={() => onChange('')} className="shrink-0 w-6 h-6 flex items-center justify-center text-text-muted hover:text-foreground"><X aria-hidden className="w-3.5 h-3.5" /></button>}
    </label>
  );
}
