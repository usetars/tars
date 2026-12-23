import type { ReactNode } from 'react';
import { InBlock, OnPage } from './SettingsCard';

interface SettingsBlockProps {
  /** The anchor a link or a search result scrolls to: the block's id. */
  id: string;
  /** The block's title, 13 in the muted ink above its card; none when it would repeat the page's title. */
  title?: string;
  /** A block's one action, at the right of its title (Add a Hermes connection...). */
  action?: ReactNode;
  /** As the 3.0.0 frames draw it (15.184, 15.185): the title at 20 in the ink, the rows on the page, no card. */
  onPage?: boolean;
  children: ReactNode;
}

/** A section of a tab whose 3.0.0 frames are applied: its title and its one action on a line, its rows under it. */
export const PageSection = ({ title, action, children }: { title?: string; action?: ReactNode; children: ReactNode }) => (
  <>
    {(title || action) && (
      <div className={`flex items-center justify-between gap-3 mb-1.5 ${action ? 'min-h-10' : ''}`}>
        {title && <h2 className="text-[20px] font-semibold leading-[1.3] text-foreground">{title}</h2>}
        {action}
      </div>
    )}
    <InBlock.Provider value>
      <OnPage.Provider value>{children}</OnPage.Provider>
    </InBlock.Provider>
  </>
);

/**
 * One titled block of a settings page (the page type of 18 December, settings-1812/carte.md section 3): the title in
 * the muted ink, then a card (surface, a 1 px border) holding its rows of 52.
 */
export const SettingsBlock = ({ id, title, action, onPage = false, children }: SettingsBlockProps) => onPage ? (
  <section id={`settings-block-${id}`} data-settings-block={id} className="scroll-mt-4">
    <PageSection title={title} action={action}>{children}</PageSection>
  </section>
) : (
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
