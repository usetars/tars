import { ArrowLeft, ChevronRight } from 'lucide-react';
import { Button } from '@/components/ui';

/** The way back from a page inside a tab: the tab, then the page's name (15.165 of design/b/settings.pen). */
export const SettingsCrumb = ({ tab, title, onBack }: { tab: string; title: string; onBack: () => void }) => (
  <div className="flex items-center gap-2.5">
    <Button size="sm" aria-label={`Back to ${tab}`} onClick={onBack}>
      <ArrowLeft className="w-3.5 h-3.5" aria-hidden />
    </Button>
    <span className="text-[14px] text-muted-foreground">{tab}</span>
    <ChevronRight className="w-[13px] h-[13px] shrink-0 text-muted-foreground" aria-hidden />
    <h2 className="min-w-0 truncate text-[14px] font-medium text-foreground">{title}</h2>
  </div>
);
