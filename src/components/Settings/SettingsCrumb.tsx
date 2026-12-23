import { Fragment } from 'react';
import { ArrowLeft, ChevronRight } from 'lucide-react';
import { Button } from '@/components/ui';

/**
 * The way back from a page inside a tab: the tab, the page it was opened from if there is one, then its own name (15.165
 * and 15.171 of design/b/settings.pen). The button goes back one page.
 */
export const SettingsCrumb = ({ tab, from, title, onBack }: { tab: string; from?: string; title: string; onBack: () => void }) => (
  <div className="flex items-center gap-2.5">
    <Button size="sm" aria-label={`Back to ${from ?? tab}`} onClick={onBack}>
      <ArrowLeft className="w-3.5 h-3.5" aria-hidden />
    </Button>
    {[tab, from].filter(Boolean).map(name => (
      <Fragment key={name}>
        <span className="text-[14px] text-muted-foreground">{name}</span>
        <ChevronRight className="w-[13px] h-[13px] shrink-0 text-muted-foreground" aria-hidden />
      </Fragment>
    ))}
    <h2 className="min-w-0 truncate text-[14px] font-medium text-foreground">{title}</h2>
  </div>
);
