import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { durations, partOf, partsOf, readAsked, settingsOf, SUITE_LEAVES_OUT, suiteFiles, TOGETHER, whatDiffers } from '../../e2e/parts.mjs';
import { RECORDING_SUITES } from '../../e2e/surfaces.mjs';

/**
 * The E2E suite cut into parts (e2e/parts.mjs), one per machine or per worktree.
 *
 * How it fails, written before the code:
 * 1. A spec file is in no part, and nobody plays it; or it is in two.
 * 2. A new spec file, whose duration nobody has recorded, is left out, or stops the cut.
 * 3. surfaces and chat-rooms land in two parts: known-errors.spec.ts then judges no part, and its two tests skip
 *    themselves everywhere with no red. A third suite that records page errors is left out of the same rule.
 * 4. known-errors.spec.ts is given to one part as a file, or no longer runs behind every part.
 * 5. Two machines asked for the same cut do not agree on it.
 * 6. A part that is out of range, or empty, plays nothing and passes; or more parts than there is to share.
 * 7. The parts leave out other files than the suite does (playwright.config.ts).
 * 8. A recorded duration of a file that is gone, or that is not a number, moves or stops the cut.
 * 9. One part is much heavier than the others, and the cut gains little.
 * 10. Two parts on one machine take the same ports or the same run directory; or a port or a directory the caller
 *     chose is not kept.
 * 11. The comparison of names passes with a test missing, played twice, added, or with known-errors behind some
 *     parts only.
 * 12. A port of one of the first twenty parts is one Linux lends to any connection (32768 to 60999 by default), and is
 *     taken now and then: a red that comes and goes. Or it is the installed Tars's, or another part's. Or the offset
 *     that keeps clear of them is refused, or moves `next dev` below the ports an account may take.
 */

const REPO = path.resolve(__dirname, '..', '..');
const made: string[] = [];
afterEach(() => { for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

const COUNTS = [1, 2, 4, 5, 8, 12, 20];
const files = suiteFiles(REPO);
const known = durations(REPO);

/** playwright.config.ts names a run directory in the environment when it is loaded: not this file's to keep. */
async function config() {
  const before = process.env.E2E_RUN_DIR;
  try { return (await import('../../playwright.config')).default; }
  finally { if (before === undefined) delete process.env.E2E_RUN_DIR; else process.env.E2E_RUN_DIR = before; }
}

describe('the cut', () => {
  it.each(COUNTS)('1. %i parts: every spec file is in one, and in one only', count => {
    expect(files.length).toBeGreaterThan(200);
    expect(partsOf(files, known, count).flat().sort()).toEqual(files);
  });

  it.each(COUNTS)('2. %i parts: a new file nobody has timed is in one', count => {
    const withNew = [...files, 'zz-written-today.spec.ts'];
    expect(partsOf(withNew, known, count).flat().filter(f => f === 'zz-written-today.spec.ts')).toHaveLength(1);
  });

  it('2. with no duration at all, every file is still in one part', () => {
    expect(partsOf(files, {}, 7).flat().sort()).toEqual(files);
  });

  it('2. a new file on the disk is found', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-parts-'));
    made.push(root);
    fs.mkdirSync(path.join(root, 'e2e', 'deeper'), { recursive: true });
    for (const f of ['a.spec.ts', 'deeper/b.spec.ts', 'c.bench.spec.ts', 'known-errors.spec.ts', 'cli-matrix.live.spec.ts', 'fixture.mjs']) {
      fs.writeFileSync(path.join(root, 'e2e', f), '');
    }
    expect(suiteFiles(root)).toEqual(['a.spec.ts', 'deeper/b.spec.ts']);
  });

  it.each(COUNTS)('3. %i parts: every suite that records page errors is in the same one', count => {
    const recording = Object.keys(RECORDING_SUITES).map(suite => `${suite}.spec.ts`);
    expect(recording).toEqual(expect.arrayContaining(['surfaces.spec.ts', 'chat-rooms.spec.ts']));
    expect([...TOGETHER].sort()).toEqual(recording.sort());
    const holding = partsOf(files, known, count).filter(part => part.some(f => recording.includes(f)));
    expect(holding).toHaveLength(1);
    expect(holding[0]).toEqual(expect.arrayContaining(recording));
  });

  it('4. known-errors is no file of a part, and runs behind each as the suite\'s teardown', async () => {
    expect(files).not.toContain('known-errors.spec.ts');
    const { projects } = await config();
    expect(projects!.find(p => p.name === '')!.teardown).toBe('known-errors');
    expect((projects!.find(p => p.name === 'known-errors')!.testMatch as RegExp).test('e2e/known-errors.spec.ts')).toBe(true);
  });

  it('5. the same cut whatever order the files and the durations are read in', () => {
    const backwards = Object.fromEntries(Object.entries(known).reverse());
    expect(partsOf([...files].reverse(), backwards, 8)).toEqual(partsOf(files, known, 8));
  });

  it('6. a part that is no part is refused', () => {
    for (const asked of ['0/4', '5/4', '1/0', '1', '1/', 'a/b', '1.5/4', '-1/4', '', undefined]) expect(() => readAsked(asked), String(asked)).toThrow(/part/);
    expect(readAsked('3/8')).toEqual({ part: 3, count: 8 });
    expect(() => partsOf(['a.spec.ts', 'b.spec.ts'], {}, 3)).toThrow(/3 parts/);
    // The two that stay together count for one.
    expect(() => partsOf([...TOGETHER], {}, 2)).toThrow(/2 parts/);
  });

  it('7. the files left out are those the suite leaves out', async () => {
    const { projects } = await config();
    expect(SUITE_LEAVES_OUT.source).toBe((projects!.find(p => p.name === '')!.testIgnore as RegExp).source);
  });

  it('8. a duration of a file that is gone, or that is no number, changes nothing', () => {
    const three = ['a.spec.ts', 'b.spec.ts', 'c.spec.ts'];
    const cut = partsOf(three, { 'a.spec.ts': 10, 'b.spec.ts': 5, 'c.spec.ts': 5 }, 2);
    expect(cut).toEqual([['a.spec.ts'], ['b.spec.ts', 'c.spec.ts']]);
    expect(partsOf(three, { 'a.spec.ts': 10, 'b.spec.ts': 5, 'c.spec.ts': 5, 'gone.spec.ts': 900 }, 2)).toEqual(cut);
    for (const wrong of ['long', null, -4, NaN]) {
      expect(partsOf(three, { 'a.spec.ts': 10, 'b.spec.ts': 5, 'c.spec.ts': wrong } as Record<string, number>, 2).flat().sort()).toEqual(three);
    }
  });

  it.each([2, 4, 5, 8, 12])('9. %i parts: the heaviest is within a tenth of an even share', count => {
    const seconds = partsOf(files, known, count).map(part => part.reduce((sum, f) => sum + (known[f] ?? 0), 0));
    const whole = seconds.reduce((a, b) => a + b, 0);
    expect(Math.max(...seconds)).toBeLessThan((whole / count) * 1.1);
  });

  it('1. a part names its own files', () => {
    expect(partOf(REPO, { part: 2, count: 5 })).toEqual(partsOf(files, known, 5)[1]);
  });
});

describe('what a part runs with', () => {
  it('10. ports and a run directory of its own', () => {
    const all = [1, 2, 3, 4].map(part => settingsOf({ part, count: 4 }, {}, 'now'));
    expect(new Set(all.map(s => s.E2E_PORT_OFFSET)).size).toBe(4);
    expect(new Set(all.map(s => s.E2E_RUN_DIR)).size).toBe(4);
    expect(all[0].E2E_PORT_OFFSET).toBe('0');
  });

  it('12. for twenty parts, no port Linux lends, none of the installed Tars, none of another part', async () => {
    // Every base a spec names: apiPort(31498), 31966 + PORT_OFFSET, and the `port: 31557` handed to apiPort.
    const bases = new Set<number>();
    for (const file of fs.readdirSync(path.join(REPO, 'e2e')).filter(f => f.endsWith('.spec.ts'))) {
      for (const line of fs.readFileSync(path.join(REPO, 'e2e', file), 'utf8').split('\n')) {
        if (/^\s*(\*|\/\/)/.test(line) || !/apiPort\(|PORT_OFFSET|\bport: \d/.test(line)) continue;
        for (const [port] of line.matchAll(/\b3[12]\d{3}\b/g)) bases.add(Number(port));
      }
    }
    expect(bases.size).toBeGreaterThan(150);

    const before = process.env.E2E_PORT_OFFSET;
    const owner = new Map<number, number>();
    const wrong: string[] = [];
    try {
      for (let part = 1; part <= 20; part++) {
        process.env.E2E_PORT_OFFSET = settingsOf({ part, count: 20 }, {}, 'now').E2E_PORT_OFFSET;
        vi.resetModules();
        const { PORT_OFFSET, DEV_PORT } = await import('../../e2e/ports.mjs');
        // The app takes the two ports after its own as well.
        const mine = new Set([DEV_PORT, ...[...bases].flatMap(base => [0, 1, 2].map(n => base + PORT_OFFSET + n))]);
        for (const port of mine) {
          if (port < 1024 || port >= 32768) wrong.push(`part ${part}: ${port} is not a port to take`);
          if (port >= 31415 && port <= 31417 && part > 1) wrong.push(`part ${part}: ${port} is the installed Tars's`);
          if (owner.has(port)) wrong.push(`part ${part}: ${port} is part ${owner.get(port)}'s`);
          owner.set(port, part);
        }
      }
    } finally {
      if (before === undefined) delete process.env.E2E_PORT_OFFSET; else process.env.E2E_PORT_OFFSET = before;
      vi.resetModules();
    }
    expect(wrong).toEqual([]);
  });

  it('10. what the caller set is kept, 0 too', () => {
    const kept = settingsOf({ part: 3, count: 4 }, { E2E_PORT_OFFSET: '0', E2E_RUN_DIR: 'mine' }, 'now');
    expect(kept).toEqual({ E2E_PORT_OFFSET: '0', E2E_RUN_DIR: 'mine' });
  });
});

describe('the names, whole against parts', () => {
  const whole = ['a', 'b', 'c', '[known-errors] e'];

  it('11. the same names: nothing to say', () => {
    expect(whatDiffers(whole, [['a', '[known-errors] e'], ['c', 'b', '[known-errors] e']])).toEqual([]);
  });

  it('11. missing, twice, added, and known-errors behind one part only', () => {
    expect(whatDiffers(whole, [['a', '[known-errors] e'], ['b', '[known-errors] e']])).toEqual(['in no part: c']);
    expect(whatDiffers(whole, [['a', 'b', '[known-errors] e'], ['b', 'c', '[known-errors] e']])).toEqual(['in 2 parts: b']);
    expect(whatDiffers(whole, [['a', 'b', '[known-errors] e'], ['c', 'd', '[known-errors] e']])).toEqual(['not in the whole suite: d']);
    expect(whatDiffers(whole, [['a', 'b', '[known-errors] e'], ['c']])).toEqual(['behind 1 of 2 parts: [known-errors] e']);
  });

  it('11. an empty suite, or one without known-errors, compares nothing', () => {
    expect(whatDiffers([], [[], []])).not.toEqual([]);
    expect(whatDiffers(['a'], [['a']])).not.toEqual([]);
  });
});
