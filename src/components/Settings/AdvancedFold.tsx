import { useEffect, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { InBlock } from './SettingsCard';

/**
 * The closed "Advanced" fold at the foot of a settings page (frames 5.02 and 5.03 of
 * design/settings-1812/c5-general.pen): the rare settings, out of sight until asked for, then in one card like any
 * block's rows. Its id is the block's, so a link or a search result that names it scrolls to it open.
 */
export const AdvancedFold = ({ id, defaultOpen = false, children }: { id: string; defaultOpen?: boolean; children: ReactNode }) => {
  const [open, setOpen] = useState(defaultOpen);
  // Named by a link or a search result while the page is already open: it opens then too, not only when mounted.
  useEffect(() => { if (defaultOpen) setOpen(true); }, [defaultOpen]);
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <section id={`settings-block-${id}`} data-settings-block={id} className="scroll-mt-4 border-t border-border">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(o => !o)}
        className="w-full h-10 px-0.5 flex items-center gap-2 text-left text-[12.5px] text-foreground"
      >
        <Chevron className="w-3 h-3 text-text-muted" />
        Advanced
      </button>
      {open && (
        <InBlock.Provider value>
          <div className="border border-border bg-card divide-y divide-border">{children}</div>
        </InBlock.Provider>
      )}
    </section>
  );
};
