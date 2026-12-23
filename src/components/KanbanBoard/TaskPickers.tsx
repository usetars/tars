'use client';

import { useRef, useState, type ReactNode } from 'react';
import { Bot, CircleOff, CircleUser } from 'lucide-react';
import { Menu, MenuItem } from '@/components/ui';
import { GivenToMenu } from '@/components/Schedules/GivenTo';
import { ColumnMark } from './TaskParts';

/**
 * The two values of a card that are picked, its column and who has it (9.47, 9.48 and 9.33 of design/b/kanban.pen): the
 * same menus from the panel and from the dialog that makes one, each under the face its place draws.
 */
interface PickerProps {
  value: string;
  onChoose: (value: string) => void;
  disabled?: boolean;
  className: string;
  children: ReactNode;
}

export function ColumnPicker({ columns, value, onChoose, disabled, className, children }: PickerProps & { columns: readonly string[] }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button ref={button} type="button" aria-label={`Column: ${value}`} aria-haspopup="menu" aria-expanded={open} disabled={disabled} onClick={() => setOpen(was => !was)} className={className}>{children}</button>
      {open && (
        <Menu anchor={button} label="Column" width={240} onClose={() => setOpen(false)}>
          {columns.map(column => (
            <MenuItem key={column} icon={<ColumnMark column={column} />} checked={column === value} onClick={() => { setOpen(false); if (column !== value) onChoose(column); }}>{column}</MenuItem>
          ))}
        </Menu>
      )}
    </>
  );
}

export function HolderPicker({ profiles, value, name, onChoose, disabled, className, children }: PickerProps & {
  profiles: readonly string[];
  /** Who has it, in words. */
  name: string;
}) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const groups = [
    // Empty, so not drawn: a card on an agent's lane does not reach the agent by itself.
    { label: 'Agents', icon: Bot, options: [] },
    { label: 'Hermes profiles', icon: CircleUser, options: profiles.map(one => ({ value: one, label: one })) },
    { label: '', icon: CircleOff, options: [{ value: '', label: 'Unassigned' }] },
  ];
  return (
    <>
      <button ref={button} type="button" aria-label={`Assignee: ${name}`} aria-haspopup="menu" aria-expanded={open} disabled={disabled} onClick={() => setOpen(was => !was)} className={className}>{children}</button>
      {open && <GivenToMenu anchor={button} label="Assignee" value={value} groups={groups} onChoose={next => { if (next !== value) onChoose(next); }} onClose={() => setOpen(false)} />}
    </>
  );
}
