import { Search, X } from 'lucide-react';
import { SETTINGS_PAGES } from './constants';
import type { SettingsPageId } from './types';

interface SettingsTabsProps {
  activePage: SettingsPageId;
  onNavigate: (page: SettingsPageId) => void;
  query: string;
  onQueryChange: (query: string) => void;
  /** Enter: the first result. */
  onSubmit: () => void;
}

/**
 * The seven tabs of Settings and the search at their right (15.159 of design/b/settings.pen). The tab you are on is a
 * box in the tint, never a rule. The search keeps 260, 360 in a wide window, and what the tabs leave in a narrow one.
 */
export const SettingsTabs = ({ activePage, onNavigate, query, onQueryChange, onSubmit }: SettingsTabsProps) => (
  <div data-settings-tabs className="shrink-0 flex flex-wrap items-center gap-1">
    <nav data-testid="settings-nav" aria-label="Settings" className="flex flex-wrap items-center gap-1">
      {SETTINGS_PAGES.map(page => (
        <button
          key={page.id}
          type="button"
          data-settings-page={page.id}
          aria-current={page.id === activePage ? 'page' : undefined}
          onClick={() => onNavigate(page.id)}
          className={`h-10 px-3 inline-flex items-center text-[15px] leading-[1.45] whitespace-nowrap cursor-pointer transition-colors ${page.id === activePage
            ? 'bg-accent-dim text-accent-ink'
            : 'text-text-secondary hover:text-foreground hover:bg-secondary'
          }`}
        >
          {page.label}
        </button>
      ))}
    </nav>
    <label className="ml-4 xl:ml-auto min-w-[120px] flex-1 xl:flex-none xl:w-[260px] min-[2200px]:w-[360px] h-10 px-0.5 flex items-center gap-2.5 border-b border-field focus-within:border-primary">
      <Search className="w-4 h-4 shrink-0 text-muted-foreground" aria-hidden />
      <input
        aria-label="Search settings"
        placeholder="Search"
        value={query}
        onChange={e => onQueryChange(e.target.value)}
        onKeyDown={e => {
          if (e.key === 'Enter') onSubmit();
          if (e.key === 'Escape' && query) {
            // The first Escape clears the search, and the card Settings opens in stays.
            e.preventDefault();
            onQueryChange('');
          }
        }}
        className="min-w-0 flex-1 bg-transparent outline-none text-[14.5px] leading-[1.45] text-foreground placeholder:text-muted-foreground"
      />
      {query && (
        <button type="button" aria-label="Clear search" onClick={() => onQueryChange('')} className="shrink-0 text-text-secondary hover:text-foreground cursor-pointer">
          <X className="w-3.5 h-3.5" aria-hidden />
        </button>
      )}
    </label>
  </div>
);
