import type { ReactNode } from 'react';
import { InBlock } from './SettingsCard';

interface SettingsBlockProps {
  /** The anchor a link or a search result scrolls to: the block's id. */
  id: string;
  /** The block's title, 13 in the muted ink above its card; none when it would repeat the page's title. */
  title?: string;
  /** A block's one action, at the right of its title (Add a Hermes connection...). */
  action?: ReactNode;
  children: ReactNode;
}

/**
 * One titled block of a settings page (the page type of 18 December, settings-1812/carte.md section 3): the title in
 * the muted ink, then a card (surface, a 1 px border) holding its rows of 52.
 */
export const SettingsBlock = ({ id, title, action, children }: SettingsBlockProps) => (
  <section id={`settings-block-${id}`} data-settings-block={id} className="scroll-mt-4">
    {(title || action) && (
      <div className="flex items-end justify-between gap-3 min-h-[26px] mb-2">
        {title && <h2 className="text-[13px] leading-tight text-muted-foreground">{title}</h2>}
        {action}
      </div>
    )}
    <InBlock.Provider value>
      <div className="border border-border bg-card divide-y divide-border">{children}</div>
    </InBlock.Provider>
  </section>
);
