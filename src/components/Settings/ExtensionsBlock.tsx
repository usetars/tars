import type { ReactNode } from 'react';
import { SettingsBlock } from './SettingsBlock';
import { SettingsRow } from './SettingsRow';

/**
 * The Extensions page's blocks and rows (design/settings-1812/c6-extensions.pen) are the shell's own SettingsBlock and
 * SettingsRow: these only say what Extensions puts in them. A row is one label and what sits at its right, never a
 * line under the label (the owner's rule of 18/12).
 */
export const ExtensionsBlock = ({
  id,
  title,
  children,
}: {
  /** The block's anchor (settings-block-<id>): a link or a search scrolls to it. */
  id: string;
  title: string;
  children: ReactNode;
}) => (
  <SettingsBlock id={id} title={title}>
    {children}
  </SettingsBlock>
);

export const ExtensionsRow = ({
  label,
  labelTitle,
  lead,
  right,
  strong = false,
}: {
  label: string;
  /** The label's tooltip: where a reason goes, never a line under the label. */
  labelTitle?: string;
  lead?: ReactNode;
  right?: ReactNode;
  strong?: boolean;
}) => (
  <SettingsRow
    label={lead || strong || labelTitle ? (
      <span title={labelTitle} className={`inline-flex items-center gap-2 ${strong ? 'font-semibold' : ''}`}>{lead}{label}</span>
    ) : label}
    control={right ? <div className="flex items-center gap-3">{right}</div> : undefined}
  />
);
