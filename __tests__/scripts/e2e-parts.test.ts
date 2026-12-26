import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  durations, filesNotCut, finalOf, partOf, partsOf, playPart, readAsked, reportName, settingsOf, SUITE_LEAVES_OUT, suiteFiles, testsIn, TOGETHER, untimed,
  whatDiffers,
} from '../../e2e/parts.mjs';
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
 *     that keeps clear of them is refused, or moves `next dev` below the ports an account may take. Or an offset and
 *     its opposite give two runs the same `next dev`, or an offset out of range is taken.
 * 13. A part is green having played nothing: every test skipped, or never started, and Playwright ends with 0.
 * 14. What a part played is not known, and it is green: no report, one cut short, or the one an earlier run left.
 * 15. A part played other tests than its own: one is missing, one too many, one twice.
 * 16. A test is skipped and nobody is told which, nor why.
 * 17. The last check is green without the whole suite: a part's report is missing, cut or in excess, a test failed or
 *     never started in one, the sum is not the suite, or known-errors.spec.ts judged behind no part.
 * 18. The workflow plays another number of parts than its last job asks for, keeps no report of a red part, or has a
 *     last job that a red part skips.
 * 19. A spec file in a form Playwright plays (.spec.tsx, .test.ts) is in no part, and nothing says it.
 * 20. A file with no recorded duration is counted without being named, and the times look measured.
 */

const REPO = path.resolve(__dirname, '..', '..');
const made: string[] = [];
afterEach(() => { for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

const COUNTS = [1, 2, 4, 5, 8, 12, 16, 20];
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

  it('19. every form Playwright plays by default is found, and no other', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-parts-'));
    made.push(root);
    fs.mkdirSync(path.join(root, 'e2e'));
    const played = ['spec', 'test'].flatMap(kind => ['ts', 'tsx', 'js', 'jsx', 'mts', 'cts', 'mjs', 'cjs'].map(end => `${kind}-${end}.${kind}.${end}`));
    for (const f of [...played, 'spec.ts', 'a.specs.ts', 'a.spec.json', 'a.spec.ts.snap']) fs.writeFileSync(path.join(root, 'e2e', f), '');
    expect(suiteFiles(root)).toEqual([...played].sort());
  });

  it('19. a file Playwright lists and no part holds is named', () => {
    const whole = [{ name: 'a', file: 'a.spec.ts', known: false }, { name: 'b', file: 'b.story.ts', known: false }, { name: 'c', file: 'b.story.ts', known: false },
      { name: 'k', file: 'known-errors.spec.ts', known: true }];
    expect(filesNotCut(whole, ['a.spec.ts'])).toEqual(['b.story.ts']);
    expect(filesNotCut(whole, ['a.spec.ts', 'b.story.ts'])).toEqual([]);
  });

  it('20. the files with no usable duration are named', () => {
    const three = ['a.spec.ts', 'b.spec.ts', 'c.spec.ts', 'd.spec.ts'];
    expect(untimed(three, { 'a.spec.ts': 0, 'b.spec.ts': -4, 'c.spec.ts': 'long' } as unknown as Record<string, number>)).toEqual(three.slice(1));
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

  it.each([2, 4, 5, 8, 12, 16])('9. %i parts: the heaviest is within a tenth of an even share', count => {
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

  /** Every base a spec names: apiPort(31498), 31966 + PORT_OFFSET, and the `port: 31557` handed to apiPort. */
  function basesNamed() {
    const bases = new Set<number>();
    for (const file of fs.readdirSync(path.join(REPO, 'e2e')).filter(f => f.endsWith('.spec.ts'))) {
      for (const line of fs.readFileSync(path.join(REPO, 'e2e', file), 'utf8').split('\n')) {
        if (/^\s*(\*|\/\/)/.test(line) || !/apiPort\(|PORT_OFFSET|\bport: \d/.test(line)) continue;
        for (const [port] of line.matchAll(/\b3[12]\d{3}\b/g)) bases.add(Number(port));
      }
    }
    expect(bases.size).toBeGreaterThan(150);
    return [...bases];
  }

  /** e2e/ports.mjs as a run with this offset loads it. */
  async function portsAt(offset: string) {
    const before = process.env.E2E_PORT_OFFSET;
    try {
      process.env.E2E_PORT_OFFSET = offset;
      vi.resetModules();
      return await import('../../e2e/ports.mjs');
    } finally {
      if (before === undefined) delete process.env.E2E_PORT_OFFSET; else process.env.E2E_PORT_OFFSET = before;
      vi.resetModules();
    }
  }

  /** The ports a run at this offset takes. The app takes the two after its own as well. */
  async function taken(offset: string, bases: number[]) {
    const { PORT_OFFSET, DEV_PORT } = await portsAt(offset);
    return [...new Set([DEV_PORT, ...bases.flatMap(base => [0, 1, 2].map(n => base + PORT_OFFSET + n))])];
  }

  it('12. for twenty parts, no port Linux lends, none of the installed Tars, none of another part', async () => {
    const bases = basesNamed();
    const owner = new Map<number, number>();
    const wrong: string[] = [];
    for (let part = 1; part <= 20; part++) {
      for (const port of await taken(settingsOf({ part, count: 20 }, {}, 'now').E2E_PORT_OFFSET, bases)) {
        if (port < 1024 || port >= 32768) wrong.push(`part ${part}: ${port} is not a port to take`);
        if (port >= 31415 && port <= 31417 && part > 1) wrong.push(`part ${part}: ${port} is the installed Tars's`);
        if (owner.has(port)) wrong.push(`part ${part}: ${port} is part ${owner.get(port)}'s`);
        owner.set(port, part);
      }
    }
    expect(wrong).toEqual([]);
  });

  it('12. an offset and its opposite never meet, nor any two whole thousands', async () => {
    const bases = basesNamed();
    const owner = new Map<number, number>();
    const wrong: string[] = [];
    for (let offset = -20_000; offset <= 20_000; offset += 1000) {
      for (const port of await taken(String(offset), bases)) {
        if (owner.has(port)) wrong.push(`${offset}: ${port} is ${owner.get(port)}'s`);
        owner.set(port, offset);
      }
    }
    expect(wrong).toEqual([]);
  });

  it('12. an offset going up moves `next dev` as it always did', async () => {
    for (const offset of [0, 7, 500, 20_000]) expect((await portsAt(String(offset))).DEV_PORT).toBe(3100 + offset);
  });

  it.each(['-20001', '20001', '-1500', '-7', '1.5', 'abc', ' 3'])('12. the offset %j is refused', async offset => {
    await expect(portsAt(offset)).rejects.toThrow(/E2E_PORT_OFFSET/);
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

type Test = { title: string; file?: string; project?: string; ends?: string[]; expected?: string; status?: string; why?: string };

/** A report as Playwright's JSON reporter writes it, cut to what is read of it. */
function report(tests: Test[], errors: { message: string }[] = []) {
  return {
    errors,
    suites: tests.map(({ title, file = 'a.spec.ts', project = '', ends = ['passed'], expected = 'passed', status = 'expected', why }) => ({
      title: file, file, specs: [],
      suites: [{
        title: 'group', file,
        specs: [{
          title, file,
          tests: [{
            projectName: project, expectedStatus: expected, status, results: ends.map(end => ({ status: end, annotations: [] })),
            annotations: expected === 'skipped' ? [{ type: 'skip', ...(why ? { description: why } : {}) }] : [],
          }],
        }],
      }],
    })),
  };
}
const skipped = (test: Test): Test => ({ ends: ['skipped'], expected: 'skipped', status: 'skipped', ...test });
const failed = (test: Test): Test => ({ ends: ['failed'], status: 'unexpected', ...test });
const KNOWN: Test = { title: 'judges', file: 'known-errors.spec.ts', project: 'known-errors' };
const named = (title: string, file = 'a.spec.ts', project = '') => `[${project}] ${file} > group > ${title}`;

describe('what a part has to show', () => {
  const HELD: Test[] = [{ title: 'one' }, { title: 'two' }];

  /** One part of one, in a folder of its own, with Playwright's list and its run played by stand-ins. */
  function play(ran: unknown, { status = 0, left, list = [...HELD, KNOWN] }: { status?: number | null; left?: unknown; list?: Test[] } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-parts-'));
    made.push(root);
    fs.mkdirSync(path.join(root, 'e2e'));
    fs.writeFileSync(path.join(root, 'e2e', 'a.spec.ts'), '');
    fs.writeFileSync(path.join(root, 'e2e', 'durations.json'), '{}');
    const file = path.join(root, 'test-results', 'parts', reportName({ part: 1, count: 1 }));
    const write = (text: unknown) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, typeof text === 'string' ? text : JSON.stringify(text));
    };
    if (left !== undefined) write(left);
    const said: string[] = [];
    const code = playPart(root, { part: 1, count: 1 }, [], {
      list: () => testsIn(report(list)),
      run: (_args: string[], options: { env: Record<string, string> }) => {
        expect(options.env.E2E_PART_REPORT).toBe(file);
        if (ran !== undefined) write(ran);
        return { status };
      },
      say: (line: string) => said.push(line),
    });
    return { code, said: said.join('\n') };
  }

  it('13. every test of its list played: green', () => {
    expect(play(report([...HELD, KNOWN]))).toMatchObject({ code: 0, said: expect.stringContaining('3 played, 0 skipped') });
  });

  it('13. every test skipped is red, known-errors played or not', () => {
    for (const last of [KNOWN, skipped(KNOWN)]) {
      expect(play(report([...HELD.map(skipped), last]))).toMatchObject({ code: 1, said: expect.stringContaining('no test was played') });
    }
  });

  it.each<[string, Test]>([
    ['with no result at all', { title: 'two', ends: [], status: 'skipped' }],
    ['given up', { title: 'two', ends: ['skipped'], status: 'skipped' }],
    ['interrupted', { title: 'two', ends: ['interrupted'], status: 'skipped' }],
  ])('13. a test that never ended, %s, is red though Playwright calls it skipped', (_, test) => {
    expect(play(report([HELD[0], test, KNOWN]))).toMatchObject({ code: 1, said: expect.stringContaining(`never played: ${named('two')}`) });
  });

  it('14. no report, or one cut short, is red', () => {
    expect(play(undefined)).toMatchObject({ code: 1, said: expect.stringContaining('no report') });
    expect(play(JSON.stringify(report(HELD)).slice(0, 40))).toMatchObject({ code: 1, said: expect.stringContaining('cannot be read') });
    for (const other of ['null', '{}', '[]', '']) expect(play(other).code, other).toBe(1);
  });

  it('14. the report an earlier run left is not this one\'s', () => {
    expect(play(undefined, { left: report([...HELD, KNOWN]) })).toMatchObject({ code: 1, said: expect.stringContaining('no report') });
  });

  it('15. a test missing, one too many, or one twice is red, and named', () => {
    expect(play(report([HELD[0], KNOWN]))).toMatchObject({ code: 1, said: expect.stringContaining(`listed for it, and not in its report: ${named('two')}`) });
    expect(play(report([...HELD, { title: 'three' }, KNOWN]))).toMatchObject({ code: 1, said: expect.stringContaining(`in its report, and not listed for it: ${named('three')}`) });
    expect(play(report([...HELD, HELD[1], KNOWN]))).toMatchObject({ code: 1, said: expect.stringContaining(`in its report, and not listed for it: ${named('two')}`) });
    expect(play(report(HELD))).toMatchObject({ code: 1, said: expect.stringContaining('not in its report: [known-errors]') });
  });

  it('16. a skipped test is allowed, named, with its reason or the word that it gives none', () => {
    const some = play(report([HELD[0], skipped({ title: 'two', why: 'not on this system' }), skipped(KNOWN)]));
    expect(some).toMatchObject({ code: 0, said: expect.stringContaining('1 played, 2 skipped') });
    expect(some.said).toContain(`skipped: ${named('two')}: not on this system`);
    expect(some.said).toContain('judges: no reason given');
  });

  it('15. a failure, or an error outside any test, is red whatever Playwright ends with', () => {
    expect(play(report([HELD[0], failed(HELD[1]), KNOWN]))).toMatchObject({ code: 1, said: expect.stringContaining(`failed: ${named('two')}`) });
    expect(play(report([...HELD, KNOWN], [{ message: 'worker gone' }]))).toMatchObject({ code: 1, said: expect.stringContaining('worker gone') });
    for (const status of [1, 130, null]) expect(play(report([...HELD, KNOWN]), { status }).code, String(status)).not.toBe(0);
  });

  it('19. a file Playwright plays and no part holds stops the part', () => {
    expect(() => play(report([...HELD, KNOWN]), { list: [...HELD, { title: 'x', file: 'b.story.ts' }, KNOWN] })).toThrow(/b\.story\.ts/);
  });

  it('20. it names its files with no duration', () => {
    expect(play(report([...HELD, KNOWN])).said).toMatch(/no recorded duration.*a\.spec\.ts/);
  });
});

describe('the last check, over the reports of every part', () => {
  const ONE: Test = { title: 'one' };
  const TWO: Test = { title: 'two', file: 'b.spec.ts' };
  const whole = testsIn(report([ONE, TWO, KNOWN]));

  function check(reports: Record<string, unknown>) {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-parts-'));
    made.push(folder);
    for (const [file, text] of Object.entries(reports)) fs.writeFileSync(path.join(folder, file), typeof text === 'string' ? text : JSON.stringify(text));
    return finalOf(folder, whole, [['a.spec.ts'], ['b.spec.ts']]);
  }
  const FIRST = reportName({ part: 1, count: 2 });
  const SECOND = reportName({ part: 2, count: 2 });
  const good = { [FIRST]: report([ONE, KNOWN]), [SECOND]: report([TWO, skipped(KNOWN)]) };

  it('17. every report, every test once, known-errors judged once: green, and the sum is the suite', () => {
    expect(check(good)).toMatchObject({ wrong: [], played: 3, skipped: [] });
  });

  it('17. a report missing, cut, or that is no part of these is red', () => {
    expect(check({ [FIRST]: good[FIRST] }).wrong.join('\n')).toMatch(/part 2: no report/);
    expect(check({ ...good, [SECOND]: '{"suites": [' }).wrong.join('\n')).toMatch(/part 2: its report cannot be read/);
    expect(check({ ...good, [reportName({ part: 1, count: 3 })]: good[FIRST] }).wrong.join('\n')).toMatch(/part-1-of-3/);
    expect(check({}).wrong).not.toEqual([]);
    expect(finalOf(path.join(os.tmpdir(), 'tars-no-such-folder'), whole, [['a.spec.ts'], ['b.spec.ts']]).wrong).not.toEqual([]);
  });

  it('17. a failure, a test never started, a part that played nothing or another\'s tests is red', () => {
    const last = skipped(KNOWN);
    expect(check({ ...good, [SECOND]: report([failed(TWO), last]) }).wrong.join('\n')).toMatch(/part 2: failed: .*two/);
    expect(check({ ...good, [SECOND]: report([{ ...TWO, ends: [], status: 'skipped' }, last]) }).wrong.join('\n')).toMatch(/part 2: never played: .*two/);
    expect(check({ ...good, [SECOND]: report([skipped(TWO), last]) }).wrong.join('\n')).toMatch(/part 2: no test was played/);
    expect(check({ ...good, [SECOND]: good[FIRST] }).wrong.join('\n')).toMatch(/part 2: listed for it, and not in its report: .*two/);
  });

  it('17. a sum that is not the suite is red', () => {
    const { wrong } = check({ ...good, [SECOND]: report([KNOWN]) });
    expect(wrong.join('\n')).toMatch(/make 2, and the whole suite is 3/);
  });

  it('17. known-errors judged behind no part is red', () => {
    expect(check({ ...good, [FIRST]: report([ONE, skipped(KNOWN)]) }).wrong.join('\n')).toMatch(/judged behind no part: .*judges/);
  });

  it('16. what was skipped is named, with its reason', () => {
    const three: Test = { title: 'three', why: 'not on this system' };
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-parts-'));
    made.push(folder);
    fs.writeFileSync(path.join(folder, reportName({ part: 1, count: 1 })), JSON.stringify(report([ONE, skipped(three), KNOWN])));
    expect(finalOf(folder, testsIn(report([ONE, three, KNOWN])), [['a.spec.ts']])).toMatchObject({ wrong: [], played: 2, skipped: [`${named('three')}: not on this system`] });
  });
});

describe('the workflow that plays the parts', () => {
  type Step = { uses?: string; run?: string; if?: string; with?: Record<string, unknown> };
  type Job = { needs?: string; if?: string; steps: Step[]; strategy?: { 'fail-fast'?: boolean; matrix: { part: number[] } } };
  const { load } = createRequire(require.resolve('app-builder-lib'))('js-yaml') as { load(text: string): unknown };
  const { jobs } = load(fs.readFileSync(path.join(REPO, '.github', 'workflows', 'ci-windows.yml'), 'utf8')) as { jobs: Record<string, Job> };
  const last = () => Object.entries(jobs).find(([, job]) => job.steps.some(step => step.run?.includes('e2e:part -- --final')))![1];

  it('18. the parts are 1 to N, and the last job asks for N reports, whatever became of them', () => {
    const { part } = jobs.e2e.strategy!.matrix;
    expect(part).toEqual(part.map((_, i) => i + 1));
    expect(jobs.e2e.strategy!['fail-fast']).toBe(false);
    expect(jobs.e2e.steps.map(step => step.run)).toContain('npm run e2e:part -- ${{ matrix.part }}/${{ strategy.job-total }}');
    expect(last().needs).toBe('e2e');
    expect(last().if).toBe('${{ always() }}');
    expect(last().steps.map(step => step.run)).toContain(`npm run e2e:part -- --final ${part.length} reports`);
  });

  it('18. each part leaves its report, red or not, and the last job takes them all', () => {
    const kept = jobs.e2e.steps.find(step => step.uses?.startsWith('actions/upload-artifact@') && step.with?.path === 'test-results/parts/')!;
    expect(kept.if).toBe('always()');
    expect(kept.with).toMatchObject({ name: 'e2e-part-${{ matrix.part }}', 'if-no-files-found': 'error', overwrite: true });
    const taken = last().steps.find(step => step.uses?.startsWith('actions/download-artifact@'))!;
    expect(taken.with).toEqual({ pattern: 'e2e-part-*', path: 'reports', 'merge-multiple': true });
  });
});
