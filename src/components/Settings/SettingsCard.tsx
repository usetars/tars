import { createContext, useContext, type ReactNode } from 'react';

interface SettingsCardProps {
  children: ReactNode;
  className?: string;
}

/** Set by a `<SettingsBlock>`: its card is already drawn, so a card inside it only separates its rows. */
export const InBlock = createContext(false);

/** Set by a tab's block (design/b/settings.pen): its rows lie on the page, 68 high under a hairline, with no inset. */
export const OnPage = createContext(false);

/**
 * The surface a settings block's rows sit on: one bordered card, its rows separated by the card's own hairlines
 * (`divide-y`), so no row draws a border of its own.
 *
 * Inside a `<SettingsBlock>` (the page type of 18 December: a page is titled blocks, each a card), the block draws
 * the card, and this only keeps the hairlines, so a section written for its own card does not get a second border.
 *
 * Children are expected to be `<SettingsRow>`s. No section may hand-roll a row.
 */
export const SettingsCard = ({ children, className = '' }: SettingsCardProps) => {
  const inBlock = useContext(InBlock);
  const onPage = useContext(OnPage);
  // Its rows draw their own hairline there.
  if (onPage) return <div className={className}>{children}</div>;
  if (inBlock) return <div className={`divide-y divide-border ${className}`}>{children}</div>;
  return (
    <div className={`flex-1 min-h-0 overflow-y-auto border border-border bg-card divide-y divide-border ${className}`}>
      {children}
    </div>
  );
};
