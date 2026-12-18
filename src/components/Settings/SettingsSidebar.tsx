import { useEffect, useMemo, useState } from 'react';
import { Search } from 'lucide-react';
import { Panel, Dropdown, Input } from '@/components/ui';
import { SETTINGS_NAV } from './constants';
import type { SettingsNavGroup } from './constants';
import { settingsSectionOffered } from '@/lib/claude-accounts-offered';
import type { SettingsPageId, SettingsSection } from './types';

interface SettingsSidebarProps {
  activePage: SettingsPageId;
  /** A page, and the block in it to scroll to (a search result), or none for its top. */
  onNavigate: (page: SettingsPageId, block?: SettingsSection) => void;
}

/** What a search finds: a page by its name, or a block of it by its title or its words. */
interface Hit { page: SettingsPageId; pageLabel: string; block?: SettingsSection; label: string }

function searchSettings(nav: SettingsNavGroup[], query: string): Hit[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const hits: Hit[] = [];
  for (const group of nav) {
    for (const page of group.pages) {
      if (page.label.toLowerCase().includes(q)) hits.push({ page: page.id, pageLabel: page.label, label: page.label });
      for (const block of page.blocks) {
        if (block.title === page.label) continue;
        const words = [block.title, ...(block.keywords ?? [])].map(w => w.toLowerCase());
        if (words.some(w => w.includes(q))) hits.push({ page: page.id, pageLabel: page.label, block: block.id, label: block.title || page.label });
      }
    }
  }
  return hits;
}

/**
 * The column of Settings (the map of 18 December): "Search settings" on top, then the nine pages in four groups,
 * all in sight. A group's title is grey and never clickable; the page you are on is a box (the tint), never a rule.
 */
export const SettingsSidebar = ({ activePage, onNavigate }: SettingsSidebarProps) => {
  // Not Claude accounts on a Windows build (lib/claude-accounts-offered.ts): read after hydration, as the bridge is.
  const [nav, setNav] = useState(SETTINGS_NAV);
  useEffect(() => setNav(SETTINGS_NAV.map(g => ({
    ...g,
    pages: g.pages.map(p => ({ ...p, blocks: p.blocks.filter(b => settingsSectionOffered(b.id)) })),
  }))), []);
  const [query, setQuery] = useState('');
  const hits = useMemo(() => searchSettings(nav, query), [nav, query]);

  const go = (hit: Hit) => { onNavigate(hit.page, hit.block); setQuery(''); };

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
              onChange={e => setQuery(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && hits[0]) go(hits[0]);
                if (e.key === 'Escape') setQuery('');
              }}
              className="border-0 bg-transparent px-0 focus:border-0"
            />
          </label>
        </div>
        <nav data-testid="settings-nav" className="flex-1 min-h-0 overflow-y-auto p-2">
          {query.trim() ? (
            <div data-settings-search-results className="space-y-0.5">
              {hits.length === 0 && <p className="px-2 py-2 text-xs text-muted-foreground">Nothing matches</p>}
              {hits.map(hit => (
                <button
                  key={`${hit.page}:${hit.block ?? ''}`}
                  type="button"
                  onClick={() => go(hit)}
                  className="w-full flex items-center gap-2 px-2 h-8 text-left text-xs text-muted-foreground hover:text-foreground hover:bg-accent-dim transition-colors"
                >
                  <span className="truncate text-foreground">{hit.label}</span>
                  {hit.block && <span className="ml-auto shrink-0 truncate">{hit.pageLabel}</span>}
                </button>
              ))}
            </div>
          ) : (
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
                        aria-current={page.id === activePage ? 'page' : undefined}
                        onClick={() => onNavigate(page.id)}
                        className={`w-full flex items-center px-2 h-8 text-left text-[12.5px] border transition-colors ${page.id === activePage
                          ? 'text-foreground bg-accent-dim border-primary'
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
          )}
        </nav>
      </Panel>

      {/* Narrow window: one select of the nine pages */}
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
