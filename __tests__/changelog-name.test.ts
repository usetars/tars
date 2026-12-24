import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import ts from 'typescript';

/**
 * The page of releases is called Changelog everywhere the app names it (FRO-905). How it can fail, written before the
 * change:
 * 1. a text a person reads still says What's New: the row of More, the page's title, a button of Settings, a text main
 *    sends, whatever its case and its apostrophe, written as an entity too;
 * 2. an entry of the changelog that says the page was renamed is taken for a text left behind, or that file moves and is
 *    read with the others;
 * 3. a file moves, or the reading finds no text at all, and the test passes on nothing;
 * 4. the words the search accepts are taken for a text shown, or a text shown hides behind them.
 */

const ROOT = path.resolve(__dirname, '..');
const OLD = /what(?:['\u2019]|&(?:apos|rsquo|#39|#x27|#8217);)?s new\b/i;
/** What each release said, in its own words: it may name the page by its old name. */
const ENTRIES = 'src/data/changelog.ts';
/** What the search finds a page by and never shows: the `also` of a page (src/components/NewShell/more-pages.tsx). */
const isSearchedOnly = (node: ts.Node) =>
  ts.isPropertyAssignment(node.parent) && node.parent.name.getText() === 'also' && node.parent.initializer === node;

/** Every text of a program: its strings, its templates and what its JSX says, never its comments. */
function texts(rel: string, source: string): Array<{ where: string; text: string; searched: boolean }> {
  const file = ts.createSourceFile(rel, source, ts.ScriptTarget.Latest, true, rel.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const out: Array<{ where: string; text: string; searched: boolean }> = [];
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteralLike(node) || ts.isJsxText(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) {
      out.push({ where: `${rel}:${file.getLineAndCharacterOfPosition(node.getStart()).line + 1}`, text: node.text, searched: isSearchedOnly(node) });
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return out;
}

function sources(dir: string): string[] {
  return fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap(entry => {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return ['node_modules', 'dist', '.next', 'out'].includes(entry.name) ? [] : sources(rel);
    return /\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts') ? [rel] : [];
  });
}

const read = (rel: string) => texts(rel, fs.readFileSync(path.join(ROOT, rel), 'utf8'));

describe('the page of releases is called Changelog', () => {
  const all = ['src', 'electron'].flatMap(sources).filter(rel => rel !== ENTRIES).flatMap(read);

  it('no text of the app says its old name (1, 4)', () => {
    expect(all.filter(t => !t.searched && OLD.test(t.text)).map(t => `${t.where} ${t.text.trim()}`)).toEqual([]);
  });

  it('its page and its row of More say Changelog, and the texts were read (3)', () => {
    expect(all.length).toBeGreaterThan(5_000);
    for (const rel of ['src/app/whats-new/page.tsx', 'src/components/NewShell/more-pages.tsx', 'src/components/Settings/UpdateRow.tsx']) {
      expect(read(rel).filter(t => t.text === 'Changelog').length, rel).toBe(1);
    }
  });

  it('the entries of the changelog are where they are left out from (2)', () => {
    expect(read(ENTRIES).length).toBeGreaterThan(100);
    expect(all.some(t => t.where.startsWith(ENTRIES))).toBe(false);
  });

  it('reads every way a text is written, and only the texts (1, 4)', () => {
    const said = texts('a.tsx', [
      "// What's New in a comment",
      "const a = 'What\u2019s new'; const b = `${a} what's new`; const c = { label: 'Whats New', also: \"What's New\" };",
      'const d = <p title="What&#39;s New">What&apos;s new</p>;',
      "const e = 'what is new, and what was newest';",
    ].join('\n'));
    expect(said.filter(t => OLD.test(t.text)).map(t => [t.text, t.searched])).toEqual([
      ['What\u2019s new', false], [" what's new", false], ['Whats New', false], ["What's New", true], ['What&#39;s New', false], ['What&apos;s new', false],
    ]);
  });
});
