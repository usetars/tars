'use client';

import { PageHeader, SegmentedControl } from '@/components/ui';
import { useStore } from '@/store';
import { ROWS } from './rows';

/** Every shared piece in every state (rows.tsx), in the window's colours. Development only: src/app/gallery/page.tsx. */
export default function Gallery() {
  const { darkMode, setDarkMode } = useStore();
  return (
    <div>
      <PageHeader
        title="Gallery"
        actions={(
          <SegmentedControl
            ariaLabel="Gallery colors"
            value={darkMode ? 'dark' : 'light'}
            onChange={v => setDarkMode(v === 'dark')}
            options={[{ value: 'dark', label: 'Dark' }, { value: 'light', label: 'Light' }]}
          />
        )}
      />
      {ROWS.map(({ row, name, file, cells }) => (
        <section key={row} data-gallery-row={row} aria-label={name} className="flex gap-6 py-5 border-t border-border">
          <div className="w-[200px] shrink-0">
            <h2 className="text-[15px] text-foreground">{row} {name}</h2>
            <p className="mt-1 font-mono text-[11.5px] text-text-muted">{file}</p>
          </div>
          <div className="flex flex-1 min-w-0 flex-wrap items-start gap-6">
            {cells.map(({ state, piece }) => (
              <div key={state} data-gallery-state={state} className="min-w-[160px]">
                <p className="mb-2 text-[11.5px] text-text-muted">{state}</p>
                {piece}
              </div>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}
