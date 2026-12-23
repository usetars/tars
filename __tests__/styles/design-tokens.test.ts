import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * The tokens of direction B, held against the component library they are drawn in (design/b/components.pen) and
 * against what DESIGN.md says of them. Written before the field token, as the ways it can fail:
 * 1. a field's line is under 3:1 against what it sits on (the page, a card, a raised row), in either theme: the edge
 *    of a field is the only thing that says there is one (WCAG 1.4.11), and the strong line it had measured 1.68;
 * 2. a token has another value in globals.css than the variable the library draws with: the app and the frames part,
 *    each looking right alone;
 * 3. DESIGN.md writes a value the app does not have;
 * 4. the field token is not offered to Tailwind, so no piece can use it but with a raw variable.
 */

const ROOT = path.resolve(__dirname, '../..');
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');
type Theme = 'dark' | 'light';
const THEMES: Theme[] = ['dark', 'light'];

/** The CSS variables of one theme's block in globals.css. */
function tokens(theme: Theme): Record<string, string> {
  const css = read('src/app/globals.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const block = (theme === 'dark' ? /\n\.dark \{([^}]*)\}/ : /:root,\s*\.light \{([^}]*)\}/).exec(css)?.[1];
  if (!block) throw new Error(`globals.css has no ${theme} block`);
  return Object.fromEntries([...block.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map(m => [m[1], m[2].trim().toUpperCase()]));
}

/** The library's variables of one theme. */
function drawn(theme: Theme): Record<string, string> {
  const { variables } = JSON.parse(read('design/b/components.pen')) as { variables: Record<string, { value: unknown }> };
  return Object.fromEntries(Object.entries(variables).flatMap(([name, { value }]) => {
    const own = Array.isArray(value) ? value.find(v => v.theme?.mode === theme)?.value : undefined;
    return typeof own === 'string' ? [[name, own.toUpperCase()]] : [];
  }));
}

const luminance = (hex: string) => [1, 3, 5]
  .map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
  .map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
  .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

/** The library's variable, the app's, and the name DESIGN.md gives it. */
const PAIRS: Array<[string, string, string]> = [
  ['b-bg', '--background', 'bg'],
  ['b-surface', '--card', 'surface'],
  ['b-raised', '--secondary', 'surface-raised'],
  ['b-term', '--term-bg', 'term-bg'],
  ['b-line', '--border', 'border'],
  ['b-line-strong', '--border-accent', 'border-strong'],
  ['b-field', '--field', 'field'],
  ['b-text', '--foreground', 'text-primary'],
  ['b-text-2', '--muted-foreground', 'text-secondary'],
  ['b-text-3', '--text-muted', 'text-muted'],
  ['b-accent', '--accent', 'accent'],
  ['b-accent-tint', '--accent-dim', 'accent-tint'],
  ['b-accent-ink', '--accent-ink', 'accent-ink'],
  ['b-on-accent', '--primary-foreground', 'on-accent'],
  ['b-ok', '--success', 'status-running'],
  ['b-wait', '--warning', 'status-waiting'],
  ['b-err', '--danger', 'status-error'],
];

describe('direction B\'s tokens', () => {
  it.each(THEMES)('a field\'s line is at 3:1 on everything it sits on, %s (1)', (theme) => {
    const t = tokens(theme);
    for (const under of ['--background', '--card', '--secondary']) {
      expect(contrast(t['--field'] ?? t[under], t[under]), `--field on ${under}`).toBeGreaterThanOrEqual(3);
    }
  });

  it.each(THEMES)('each has the value the library draws with, %s (2)', (theme) => {
    const app = tokens(theme);
    const pen = drawn(theme);
    expect(Object.fromEntries(PAIRS.map(([, css]) => [css, app[css]])))
      .toEqual(Object.fromEntries(PAIRS.map(([variable, css]) => [css, pen[variable]])));
  });

  it('DESIGN.md writes the values the app has (3)', () => {
    const doc = read('DESIGN.md');
    const said = Object.fromEntries(PAIRS.map(([, , name]) => {
      const row = new RegExp(`^\\| \`${name}\` \\| \`(#[0-9A-Fa-f]{6})\` \\| \`(#[0-9A-Fa-f]{6})\` \\|`, 'm').exec(doc);
      return [name, row && [row[1].toUpperCase(), row[2].toUpperCase()]];
    }));
    expect(said).toEqual(Object.fromEntries(PAIRS.map(([, css, name]) => [name, [tokens('dark')[css], tokens('light')[css]]])));
  });

  it('the field token is a colour Tailwind knows (4)', () => {
    expect(read('src/app/globals.css')).toMatch(/@theme inline \{[\s\S]*--color-field: var\(--field\);/);
  });
});
