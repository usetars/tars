import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * The window's fonts are files of the repository (#632, carried into 3.0.0 with direction B's families). Written before
 * the change, as the ways it can fail:
 * 1. something under src/ still takes a font from next/font/google, which asks Google at each build: a build with no
 *    network fails, and one served other files draws every screen a little differently (22/11: 27 screenshots moved);
 * 2. fonts.css names a file that is not in public/fonts, or an address on the network;
 * 3. a file of public/fonts is one no rule names, or is not the one its README records (its sha1);
 * 4. one of the three variables globals.css reads (--font-sans-loaded, --font-mono-loaded, --font-serif-loaded) is not
 *    set, or names a family no rule declares: the window falls back to the system's font and says nothing;
 * 5. the layout preloads a file that is not there, or does not load fonts.css;
 * 6. a family's licence is not beside its files.
 */

const ROOT = path.resolve(__dirname, '../..');
const FONTS = path.join(ROOT, 'public', 'fonts');
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const css = () => read('src/app/fonts.css').replace(/\/\*[\s\S]*?\*\//g, '');
const faces = () => [...css().matchAll(/@font-face\s*\{([^}]*)\}/g)].map(m => m[1]);
const familyOf = (face: string) => /font-family:\s*"?([^";]+)"?/.exec(face)![1].trim();

function sources(dir: string): string[] {
  return fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap(e =>
    e.isDirectory() ? sources(path.join(dir, e.name)) : /\.(ts|tsx|css)$/.test(e.name) ? [path.join(dir, e.name)] : []);
}

describe('the window\'s fonts are files of the repository', () => {
  it('nothing under src takes a font from the network (1)', () => {
    const asking = sources('src').filter(f => /from ['"]next\/font\/google['"]|fonts\.(googleapis|gstatic)\.com/.test(read(f)));
    expect(asking).toEqual([]);
  });

  it('every rule reads a file of public/fonts, and every file is read by one (2, 3)', () => {
    const urls = [...css().matchAll(/url\("?([^")]+)"?\)/g)].map(m => m[1]);
    expect(urls.length).toBeGreaterThan(10);
    expect(urls.filter(u => !/^\/fonts\/[\w-]+\.woff2$/.test(u))).toEqual([]);
    const named = [...new Set(urls.map(u => path.basename(u)))].sort();
    expect(named).toEqual(fs.readdirSync(FONTS).filter(f => f.endsWith('.woff2')).sort());
  });

  it('each file is the one its README records (3)', () => {
    const recorded = Object.fromEntries([...read('public/fonts/README.md').matchAll(/^\| `([\w-]+\.woff2)` \| `([0-9a-f]{40})` \|$/gm)].map(m => [m[1], m[2]]));
    const real = Object.fromEntries(fs.readdirSync(FONTS).filter(f => f.endsWith('.woff2'))
      .map(f => [f, createHash('sha1').update(fs.readFileSync(path.join(FONTS, f))).digest('hex')]));
    expect(recorded).toEqual(real);
  });

  it('each variable the tokens read names a family a rule declares (4)', () => {
    const declared = new Set(faces().map(familyOf));
    for (const [name, family] of [['sans', 'Geist'], ['mono', 'Geist Mono'], ['serif', 'Instrument Serif']]) {
      const value = new RegExp(`--font-${name}-loaded:\\s*([^;]+);`).exec(css())?.[1] ?? '';
      const named = [...value.matchAll(/"([^"]+)"/g)].map(m => m[1]);
      expect(named, name).toEqual([family, `${family} Fallback`]);
      expect(named.filter(f => !declared.has(f)), name).toEqual([]);
      expect(read('src/app/globals.css')).toContain(`var(--font-${name}-loaded)`);
    }
  });

  it('the layout loads the rules and preloads files that are there (5)', () => {
    const layout = read('src/app/layout.tsx');
    expect(layout).toContain('import "./fonts.css";');
    const preloaded = [...layout.matchAll(/"\/fonts\/([\w-]+\.woff2)"/g)].map(m => m[1]);
    expect(preloaded.length).toBeGreaterThan(0);
    expect(preloaded.filter(f => !fs.existsSync(path.join(FONTS, f)))).toEqual([]);
  });

  it('each family\'s licence is beside its files (6)', () => {
    for (const family of new Set(faces().map(familyOf).filter(f => !f.endsWith(' Fallback')))) {
      const file = `OFL-${family.toLowerCase().replace(/ /g, '-')}.txt`;
      expect(fs.readFileSync(path.join(FONTS, file), 'utf8'), file).toContain('SIL Open Font License, Version 1.1');
    }
  });
});
