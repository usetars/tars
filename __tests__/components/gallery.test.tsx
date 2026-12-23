import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { ROWS, NOT_BUILT } from '../../src/components/Gallery/rows';

/**
 * /gallery: every shared piece in every state, one list that mirrors the rows of design/b/components.pen. How it can
 * fail, written before the code:
 * 1. a row of the drawing is missing from the page and nobody said so, or the page has a row nobody drew;
 * 2. a row carries another name than the drawing's: the two can no longer be held side by side;
 * 3. a row is empty, or one of its pieces throws;
 * 4. a production build renders it: it must never be reachable in the app that ships. That the export holds none of its
 *    code is e2e/sandbox-build.packed.spec.ts and the build pass of the run plan.
 */

type Node = { name?: string; children?: Node[] };
const drawn = (() => {
  const doc = JSON.parse(readFileSync(path.resolve('design/b/components.pen'), 'utf8')) as { children: Array<Node & { id: string }> };
  const found = new Map<number, string>();
  const walk = (n: Node) => {
    const row = /^row (\d+) (.+)$/.exec(n.name ?? '');
    if (row) found.set(Number(row[1]), row[2]);
    else n.children?.forEach(walk);
  };
  doc.children.filter(root => root.id === 'QqiMp' || root.id === 'pe8CT').forEach(walk);
  return found;
})();

afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });

describe('/gallery', () => {
  it('has every row of the drawing, or names it among those not built yet (1, 2)', () => {
    expect(drawn.size).toBeGreaterThan(30);
    const all = [...ROWS.map(r => [r.row, r.name] as const), ...NOT_BUILT].sort((a, b) => a[0] - b[0]);
    expect(all).toEqual([...drawn].sort((a, b) => a[0] - b[0]));
  });

  it.each(ROWS.map(r => [r.row, r.name, r] as const))('row %i, %s, renders each of its states (3)', (_row, _name, row) => {
    expect(row.cells.length).toBeGreaterThan(0);
    for (const cell of row.cells) expect(renderToStaticMarkup(<>{cell.piece}</>), cell.state).not.toBe('');
  });

  it('is not there in a production build (4)', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.resetModules();
    const { default: Page } = await import('../../src/app/gallery/page');
    expect(() => renderToStaticMarkup(<Page />)).toThrow(/NEXT_HTTP_ERROR_FALLBACK;404/);
  });
});
