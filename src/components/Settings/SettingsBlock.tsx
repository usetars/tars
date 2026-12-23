import type { ReactNode } from 'react';
import { InBlock, OnPage } from './SettingsCard';

interface SettingsBlockProps {
  /** The anchor a link or a search result scrolls to: the block's id. */
  id: string;
  /** The block's title; none when it would repeat the page's title. */
  title?: string;
  /** A block's one action, at the right of its title (Add a Hermes connection...). */
  action?: ReactNode;
  children: ReactNode;
}

/** A section of a tab (design/b/settings.pen): its title at 20 and its one action on a line, its rows on the page. */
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

/** One titled block of a tab, under the anchor its links scroll to. */
export const SettingsBlock = ({ id, title, action, children }: SettingsBlockProps) => (
  <section id={`settings-block-${id}`} data-settings-block={id} className="scroll-mt-4">
    <PageSection title={title} action={action}>{children}</PageSection>
  </section>
);
