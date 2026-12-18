import type { ReactNode } from 'react';
import { SettingsBlock } from './SettingsBlock';
import { SettingsRow } from './SettingsRow';

/**
 * The Extensions page's blocks and rows (design/settings-1812/c6-extensions.pen) are the shell's own SettingsBlock and
 * SettingsRow: these only say what Extensions puts in them, a count after the title and a lead mark before a label.
 */
export const ExtensionsBlock = ({
  id,
  title,
  count,
  right,
  children,
}: {
  /** The block's anchor (settings-block-<id>): a link or a search scrolls to it. */
  id: string;
  title: string;
  count?: number;
  right?: ReactNode;
  children: ReactNode;
}) => (
  <SettingsBlock id={id} title={count === undefined ? title : `${title} · ${count}`} action={right}>
    {children}
  </SettingsBlock>
);

export const ExtensionsRow = ({
  label,
  value,
  lead,
  right,
  strong = false,
}: {
  label: string;
  value?: ReactNode;
  lead?: ReactNode;
  right?: ReactNode;
  strong?: boolean;
}) => (
  <SettingsRow
    label={lead || strong ? (
      <span className={`inline-flex items-center gap-2 ${strong ? 'font-semibold' : ''}`}>{lead}{label}</span>
    ) : label}
    description={value ? <span className="font-mono">{value}</span> : undefined}
    control={right ? <div className="flex items-center gap-3">{right}</div> : undefined}
  />
);
