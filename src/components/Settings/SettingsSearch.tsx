import { ChevronRight, X } from 'lucide-react';
import { Button } from '@/components/ui';
import type { SettingsNavGroup } from './constants';
import type { SettingsPageId, SettingsSection } from './types';

/** What a search finds: a page by its name, or a block of it by its title or its words. */
export interface SettingsHit { page: SettingsPageId; pageLabel: string; block?: SettingsSection; label: string }

export function searchSettings(nav: SettingsNavGroup[], query: string): SettingsHit[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const hits: SettingsHit[] = [];
  for (const group of nav) {
    for (const page of group.pages) {
      let pageHit = page.label.toLowerCase().includes(q);
      const blockHits: SettingsHit[] = [];
      for (const block of page.blocks) {
        const words = [block.title, ...(block.keywords ?? [])].map(w => w.toLowerCase());
        if (!words.some(w => w.includes(q))) continue;
        // A block named as its page, or with no title of its own, is found as the page itself.
        if (!block.title || block.title === page.label) pageHit = true;
        else blockHits.push({ page: page.id, pageLabel: page.label, block: block.id, label: block.title });
      }
      if (pageHit) hits.push({ page: page.id, pageLabel: page.label, label: page.label });
      hits.push(...blockHits);
    }
  }
  return hits;
}

/** The title of the page while a search is typed (frames 5.13 and 5.14 of design/settings-1812/c5-general.pen). */
export function searchTitle(query: string, count: number): string {
  const q = `« ${query.trim()} »`;
  if (count === 0) return `No setting matches ${q}`;
  return `${count} ${count === 1 ? 'result' : 'results'} for ${q}`;
}

/**
 * The results of "Search settings", in the page (Q9 of the owner's answers, series 2): one row each, its name on the
 * left and its page on the right; the first is the one Enter opens. Nothing found: Clear search.
 */
export function SettingsSearchResults({ hits, onPick, onClear }: {
  hits: SettingsHit[];
  onPick: (hit: SettingsHit) => void;
  onClear: () => void;
}) {
  if (hits.length === 0) {
    return (
      <div className="py-1">
        <Button size="sm" onClick={onClear}><X className="w-3 h-3" />Clear search</Button>
      </div>
    );
  }
  return (
    <div data-settings-search-results className="bg-card border border-border">
      {hits.map((hit, i) => (
        <button
          key={`${hit.page}:${hit.block ?? ''}`}
          type="button"
          onClick={() => onPick(hit)}
          className={`w-full h-[52px] px-4 flex items-center gap-3 text-left border-b border-border last:border-b-0 transition-colors hover:bg-accent-dim ${i === 0 ? 'bg-accent-dim' : ''}`}
        >
          <span className="min-w-0 flex-1 truncate text-[12.5px] text-foreground">{hit.label}</span>
          {hit.block && <span className="shrink-0 text-[11.5px] text-muted-foreground">{hit.pageLabel}</span>}
          <ChevronRight className="w-3.5 h-3.5 shrink-0 text-muted-foreground" aria-hidden />
        </button>
      ))}
    </div>
  );
}
