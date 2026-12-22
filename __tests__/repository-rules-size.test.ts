import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Every rule of this repository is read by a CLI that loads only the start of
 * AGENTS.md. Codex, with no setting of its own, stops at 32,768 bytes
 * (project_doc_max_bytes) and says nothing: at 47,430 bytes, with the reference
 * tables near the top, it stopped inside Workflow Rule 1 and never saw the merge
 * rule (the Audit of #1012, 22/12).
 *
 * The ways it can fail:
 * 1. The rules grow, or a table goes back above them: the end of Core Principles
 *    passes 32,768 bytes.
 * 2. The size is counted in characters: an accent or an arrow is two or three
 *    bytes, so a file over the limit would pass.
 * 3. A rule is written after the tables, where the end of Core Principles does
 *    not see it: only the two tables may come after the rules.
 * 4. A heading is renamed and the size is measured up to nothing: a missing
 *    heading is a failure, never a pass.
 */

const CODEX_BYTES = 32_768;
const TABLES = ['## Key Files', '## Environment Variables'];
const rules = fs.readFileSync(path.join(process.cwd(), 'AGENTS.md'), 'utf-8').replace(/\r\n/g, '\n');

/** The headings, in order, each with the byte its section ends at. A `#` line inside a code block is not one. */
function sections(text: string): { heading: string; end: number }[] {
  const found: { heading: string; end: number }[] = [];
  let bytes = 0;
  let fenced = false;
  for (const line of text.split('\n')) {
    if (line.startsWith('```')) fenced = !fenced;
    if (!fenced && /^#{1,2} /.test(line)) found.push({ heading: line, end: 0 });
    bytes += Buffer.byteLength(`${line}\n`);
    if (found.length > 0) found[found.length - 1].end = bytes;
  }
  return found;
}

describe('the rules of AGENTS.md, for a CLI that stops at 32,768 bytes', () => {
  it('end, Core Principles included, before the limit', () => {
    const core = sections(rules).find(s => s.heading === '## Core Principles');
    expect(core, 'AGENTS.md has no "## Core Principles"').toBeDefined();
    expect(core!.end, 'bytes to the end of Core Principles').toBeLessThanOrEqual(CODEX_BYTES);
  });

  it('are the whole file but its two reference tables, which come last', () => {
    const all = sections(rules);
    expect(all.slice(-TABLES.length).map(s => s.heading)).toEqual(TABLES);
    for (const { heading, end } of all.slice(0, -TABLES.length)) {
      expect(end, `bytes to the end of "${heading}"`).toBeLessThanOrEqual(CODEX_BYTES);
    }
  });

  it('are counted in bytes, not in characters', () => {
    expect(sections('# é→')).toEqual([{ heading: '# é→', end: 8 }]);
  });
});
