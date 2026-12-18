import { useEffect, useState } from 'react';
import { Search } from 'lucide-react';
import { Panel, Dropdown, Input } from '@/components/ui';
import { SETTINGS_NAV } from './constants';
import { settingsSectionOffered } from '@/lib/claude-accounts-offered';
import type { SettingsPageId, SettingsSection } from './types';

interface SettingsSidebarProps {
  activePage: SettingsPageId;
  /** A page, and the block in it to scroll to (a search result), or none for its top. */
  onNavigate: (page: SettingsPageId, block?: SettingsSection) => void;
  /** What is typed in "Search settings": its results are drawn in the page (Q9), not in this column. */
  query: string;
  onQueryChange: (query: string) => void;
  /** Enter: the first result. */
  onSubmit: () => void;
}

/**
 * The column of Settings (the map of 18 December): "Search settings" on top, then the eight pages in four groups,
 * all in sight. A group's title is grey and never clickable; the page you are on is a box (the tint), never a rule.
 */
export const SettingsSidebar = ({ activePage, onNavigate, query, onQueryChange, onSubmit }: SettingsSidebarProps) => {
  // Not Claude accounts on a Windows build (lib/claude-accounts-offered.ts): read after hydration, as the bridge is.
  const [nav, setNav] = useState(SETTINGS_NAV);
  useEffect(() => setNav(SETTINGS_NAV.map(g => ({
    ...g,
    pages: g.pages.map(p => ({ ...p, blocks: p.blocks.filter(b => settingsSectionOffered(b.id)) })),
  }))), []);

  // While a search is typed, the page shows its results: no page of the column is the one you are on.
  const current = query.trim() ? null : activePage;

  return (
    <>
      {/* Desktop column */}
      <Panel fill padded={false} className="w-[214px] shrink-0 hidden lg:flex">
        <div className="px-3 pt-2 shrink-0">
          <label className="flex items-center gap-2 h-8 border-b border-border focus-within:border-primary">
            <Search className="w-3.5 h-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <Input
              aria-label="Search settings"
              placeholder="Search settings"
              value={query}
              onChange={e => onQueryChange(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter') onSubmit();
                if (e.key === 'Escape') onQueryChange('');
              }}
              className="border-0 bg-transparent px-0 focus:border-0"
            />
          </label>
        </div>
        <nav data-testid="settings-nav" className="flex-1 min-h-0 overflow-y-auto p-2">
          <div className="space-y-3">
            {nav.map(group => (
              <div key={group.label ?? 'top'}>
                {group.label && (
                  <p className="px-2 pb-1 text-[10px] uppercase tracking-wider text-muted-foreground">{group.label}</p>
                )}
                <div className="space-y-0.5">
                  {group.pages.map(page => (
                    <button
                      key={page.id}
                      type="button"
                      data-settings-page={page.id}
                      aria-current={page.id === current ? 'page' : undefined}
                      onClick={() => onNavigate(page.id)}
                      className={`w-full flex items-center px-2 h-8 text-left text-[12.5px] border transition-colors ${page.id === current
                        ? 'text-foreground bg-accent-dim border-transparent'
                        : 'text-muted-foreground border-transparent hover:text-foreground'
                        }`}
                    >
                      {page.label}
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </nav>
      </Panel>

      {/* Narrow window: one select of the eight pages */}
      <div className="lg:hidden mb-4 shrink-0">
        <Dropdown
          className="w-full"
          ariaLabel="Settings page"
          searchable
          value={activePage}
          onChange={v => onNavigate(v as SettingsPageId)}
          options={nav.flatMap(group => group.pages.map(page => ({
            value: page.id,
            label: page.label,
            hint: group.label ?? undefined,
          })))}
        />
      </div>
    </>
  );
};
