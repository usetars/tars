import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AddressInfo } from 'node:net';
import { advisoryFindings, askJson, checkFreshness, covers, electronFindings, lockedPackages, stillFresh } from '../../scripts/release-freshness.mjs';
import { Refusal } from '../../scripts/mac-signing.mjs';

/**
 * What a version of Tars goes out with is recent enough (scripts/release-freshness.mjs): the Electron it locks, and the
 * packages npm has a high or critical advisory for. `npm run check:freshness` asks at the start of a version, and
 * `npm run release` asks again before it builds. It stops for what ships, and warns of the rest.
 *
 * No test reaches the network: the services are stand-ins given as `ask`, and askJson talks to a server of the test.
 *
 * How it can fail, written before the code (25/12):
 * Electron:
 * E1. An Electron that misses a release of its major with a severe fix, out for more than 14 days, passes: the fix is
 *     in the release's notes (what it takes from Chromium, which Electron gives no severity: it counts as severe), or in
 *     an advisory.
 * E2. The days are counted from the newest release, or the first missed, not from the first one with a fix.
 * E10. Several releases missed have a fix, and only the first is said: once it is accepted, nobody hears of the next.
 * E3. One that is only behind is refused, or so is one whose fix has been out for 14 days or less; or either passes
 *     without a word; or the newest of its major is warned about.
 * E4. A pre-release or another major counts as the release missed; or versions are compared as text (44.9.1, 44.10.0).
 * E5. A major Electron no longer follows (not one of its three newest) passes, being the newest of that major: it gets
 *     no fix any more, so nothing ever says one is missed.
 * E6. An advisory that no release of the major fixes passes, or warns for ever: there are no days to count.
 * E7. An advisory for other versions, for something else than the npm package, or below high, refuses.
 * E8. An advisory on Electron that npm has and Electron's list has not is lost; or Electron, which the lock marks as a
 *     build tool, gets the warning of one; or the same advisory is said twice.
 * E9. A range is read wrong: a comma that means "or", a bound without its last numbers, a pre-release, a stray space;
 *     or one that cannot be read passes for one that does not cover the version.
 * Packages:
 * P1. A high or critical advisory on what ships passes, in the app's lock or in an MCP server's.
 * P2. A moderate or low one refuses the version.
 * P3. A package held twice at two versions is asked about at one only; a renamed one is asked by its folder's name.
 * P4. What is refused does not say the package, its version, where it is, or the advisory.
 * P5. An advisory on what only builds or tests Tars refuses the version, or passes without a word.
 * P6. Something that ships is taken for a build tool: the lock marks it so while the app's code imports it, or it is what
 *     such a package depends on.
 * P7. A package held twice, one copy shipped and one not, is judged by the copy the advisory does not cover.
 * P8. Twenty advisories on one build tool are twenty warnings, and nobody reads the one about something else; or grouping
 *     them hides one that refuses.
 * No answer, which is a refusal and never a pass:
 * N1. A service that is down, answers an error, a page, or nothing before the delay.
 * N2. npm answers "nothing" to everything: `{}` is also what a clean lock gets. A package known to have an advisory is
 *     asked about each time, and its advisory must come back.
 * N3. Electron's list is empty, unreadable, does not hold the locked version, or stopped long ago.
 * N4. This computer's clock is behind the list: every release looks recent.
 * N5. An advisory with a severity or an address this does not know is skipped.
 * N6. A lock is missing or unreadable, or a package in it has no version, and the rest is taken for the whole.
 * N7. The notes of a release missed, or Electron's advisories, are missing, unreadable or another release's, and that
 *     reads as no fix.
 * N8. Electron writes its notes another way: no release has a fix any more, and every delay is only a warning.
 * Accepted for a while, in a list kept outside the repository (~/.tars-private/release-exceptions.json, as check:names
 * keeps its own), which is public:
 * A1. An accepted advisory still refuses; or accepting one on a package hides another on the same package.
 * A2. One accepted until a day that has passed still counts; or one is accepted for ever, or for more than 60 days.
 * A3. A file that cannot be read, or an entry without its reason, counts as accepting nothing, or everything.
 * A4. What was accepted is not said, with the day it ends and its reason; or what is only warned about needs accepting.
 * A5. The list is missing, and that reads as nothing to accept: a version prepared on another computer would be refused
 *     for what is accepted, or worse, checked by a rule nobody sees is gone. It is a refusal, which says where it looks.
 * A6. A list in the repository is read: what we accept, and why, would be published.
 * A7. The reason of an exception that lets nothing through is on the screen: in a refusal, or for a broken entry.
 * And once HQ asked for a way out for an urgent fix, written, dated and signed by the Audit (25/12):
 * A8. An entry without the version, the name of who signed it or the path of their review counts; or the review is not
 *     there, or is empty.
 * A9. What is accepted at one version counts at another; or two versions ship and one acceptance lets both through.
 * A10. Electron: a missed fix, or a major no longer followed, cannot be accepted; or it can for more than 30 days; or
 *     accepting one missed fix hides that of a later release, or an advisory.
 * The build tried, then published:
 * R1. A build made without the check, or more than 7 days after it, or with a date in the future, is published.
 * R2. A build that needed an exception is published after the exception ended.
 */

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-25T01:00:00Z');
const daysAgo = (days: number) => new Date(NOW - days * DAY).toISOString();

const release = (version: string, days: number) => ({ version, date: daysAgo(days).slice(0, 10), fullDate: daysAgo(days) });
/** Electron's list on a day when 45 is the newest major: a nightly of the week, then stable releases. */
const LIST = [
  release('47.0.0-nightly.20261221', 4),
  release('45.8.2', 7),
  release('44.13.3', 7),
  release('44.13.3-beta.1', 60),
  release('44.13.2', 13),
  release('44.10.1', 56),
  release('44.10.0', 59),
  release('44.9.1', 70),
  release('43.9.0', 30),
  release('42.9.0', 40),
];

const advisory = (id: string, severity: string, title = 'A title') => ({ id: 1, url: `https://github.com/advisories/${id}`, title, severity, vulnerable_versions: '<9' });
const KNOWN = { minimist: [advisory('GHSA-xvch-5gv4-984h', 'critical')] };

/** The list with one release out for that many days. */
const out = (version: string, days: number) => LIST.map(r => (r.version === version ? release(version, days) : r));
const BACKPORTS = '## Other Changes\n\n* Backported fixes from upstream ANGLE, Chromium and V8. [#1](https://github.com/electron/electron/pull/1)';
/** An advisory as Electron's own repository gives it. */
const ownAdvisory = (id: string, severity: string, range: string, pkg = { ecosystem: 'npm', name: 'electron' }) => ({
  ghsa_id: id, html_url: `https://github.com/electron/electron/security/advisories/${id}`, summary: 'A title', severity,
  vulnerabilities: [{ package: pkg, vulnerable_version_range: range }],
});
const OLD = [ownAdvisory('GHSA-gggg-hhhh-jjjj', 'high', '< 20.0.0')];

/**
 * The services: Electron's list, the notes of its releases (empty but for what a case gives, by version) and its
 * advisories; and npm, which knows the canary and what a case adds.
 */
function services({
  list = LIST as unknown, notes = {} as Record<string, string>, rawNotes = undefined as unknown, own = OLD as unknown,
  npm = {} as Record<string, unknown>, canary = KNOWN as unknown,
} = {}) {
  const asked: Array<{ url: string; body?: unknown }> = [];
  const ask = async (url: string, options: { body?: unknown } = {}) => {
    asked.push({ url, body: options.body });
    if (url.includes('electronjs.org')) return list;
    if (url.includes('/security-advisories')) return own;
    const tag = /\/releases\/tags\/(v.+)$/.exec(url)?.[1];
    if (tag) return rawNotes === undefined ? { tag_name: tag, body: `# Release Notes for ${tag}\n\n${notes[tag.slice(1)] ?? ''}` } : rawNotes;
    return Object.keys(options.body as object).join() === 'minimist' ? canary : npm;
  };
  return { ask, asked };
}

let root: string;
/** The list of what is accepted, outside the checkout. */
let list: string;
const write = (file: string, content: unknown) => {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), typeof content === 'string' ? content : JSON.stringify(content));
};
const lock = (packages: Record<string, unknown>) => ({ name: 'tars', lockfileVersion: 3, packages: { '': { name: 'tars', version: '2.1.3' }, ...packages } });

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-freshness-'));
  list = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tars-freshness-list-')), 'release-exceptions.json');
  fs.writeFileSync(list, '[]');
  write('package-lock.json', lock({
    'node_modules/electron': { version: '44.13.3', dev: true },
    'node_modules/ws': { version: '8.21.3' },
    'node_modules/vite': { version: '8.3.5', dev: true },
  }));
  write('mcp-kanban/package.json', { name: 'mcp-kanban', dependencies: { zod: '^3' } });
  write('mcp-kanban/package-lock.json', lock({ 'node_modules/zod': { version: '3.25.76' } }));
  // As the repository has it: a folder of shared sources, with no dependency and no lock.
  write('mcp-shared/package.json', { name: 'mcp-shared' });
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(path.dirname(list), { recursive: true, force: true });
});

/** The refusal of a check. One that passes gives nothing of what it returned: a warning would read as the refusal. */
async function refusal(run: () => unknown): Promise<string> {
  try {
    await run();
    return 'not refused';
  } catch (err) {
    expect(err).toBeInstanceOf(Refusal);
    return (err as Error).message;
  }
}
const check = (options: Parameters<typeof services>[0] = {}) => checkFreshness({ root, list, now: NOW, ask: services(options).ask });

describe('Electron', () => {
  const found = (version: string, options: Parameters<typeof services>[0] = {}) =>
    electronFindings({ version, now: NOW, ask: services(options).ask });

  it('E1, E2. refuses one that misses a release with fixes from Chromium for more than 14 days, and says both', async () => {
    // 44.10.1 fixes nothing: the days are those of the first release that does, not of the first missed or the newest.
    const [late, ...rest] = await found('44.10.0', { notes: { '44.13.2': BACKPORTS, '44.13.3': BACKPORTS }, list: out('44.13.2', 15) });
    expect(rest, 'the next fix, still recent').toMatchObject([{ id: '44.13.3', refused: false }]);
    expect(late).toMatchObject({ package: 'electron', id: '44.13.2', refused: true });
    expect(late.text).toContain('44.13.2, out for 15 days');
    expect(late.text).toContain('44.13.3');
    expect(late.text).toContain('https://github.com/electron/electron/releases/tag/v44.13.2');
  });

  it('E10. refuses for each release missed whose fix is late, and warns once of those that are not', async () => {
    const notes = Object.fromEntries(['44.10.0', '44.10.1', '44.13.2', '44.13.3'].map(v => [v, BACKPORTS]));
    expect(await found('44.9.1', { notes })).toMatchObject([
      { id: '44.10.0', refused: true }, { id: '44.10.1', refused: true }, { id: '44.13.2', refused: false },
    ]);
  });

  it('E3. warns while the fix has been out for 14 days or less', async () => {
    for (const days of [13, 14]) {
      const [soon, ...rest] = await found('44.13.2', { notes: { '44.13.3': BACKPORTS }, list: out('44.13.3', days) });
      expect(rest).toEqual([]);
      expect(soon).toMatchObject({ id: '44.13.3', refused: false });
      expect(soon.text).toContain(`44.13.3, out for ${days} days`);
    }
    expect(await found('44.13.2', { notes: { '44.13.3': BACKPORTS }, list: out('44.13.3', 15) })).toMatchObject([{ refused: true }]);
  });

  it('E3. warns of one that is only behind, and says nothing of the newest of its major', async () => {
    const [behind, ...rest] = await found('44.13.2', { list: out('44.13.3', 29) });
    expect(rest).toEqual([]);
    expect(behind).toMatchObject({ package: 'electron', id: 'behind', refused: false });
    expect(behind.text).toMatch(/44\.13\.2.*44\.13\.3.*29 days/);
    expect(await found('44.13.3', { notes: { '45.8.2': BACKPORTS } })).toEqual([]);
  });

  it('E1. knows a fix by each way Electron\'s notes name one', async () => {
    for (const line of ['* Backported fixes from upstream ANGLE, Chromium and V8.', '* Updated Chromium to 152.0.7977.169.', '* Security: backported fix for CVE-2020-1.', '* Fixed CVE-2020-1.']) {
      expect(await found('44.13.2', { notes: { '44.13.3': line }, list: out('44.13.3', 15) }), line).toMatchObject([{ refused: true }]);
    }
  });

  it('E4. counts neither a pre-release nor another major, and reads versions as numbers', async () => {
    // 44.13.3-beta.1 has been out for 60 days and 45.8.2 is newer: neither is a release 44.13.3 missed.
    expect(await found('44.13.3', { notes: { '45.8.2': BACKPORTS, '44.13.3-beta.1': BACKPORTS } })).toEqual([]);
    // As text, 44.9.1 would be newer than 44.10.0 and miss nothing.
    expect((await found('44.9.1', { notes: { '44.10.0': BACKPORTS } }))[0].text).toContain('44.10.0, out for 59 days');
  });

  it('E5. refuses a major Electron no longer follows, the newest of it included', async () => {
    expect(await found('43.9.0')).toEqual([]);
    expect(await found('42.9.0')).toMatchObject([{ id: 'unsupported', refused: true }]);
  });

  it('E1, E3. an advisory of Electron refuses once its fix has been out for more than 14 days, and warns before', async () => {
    const own = [ownAdvisory('GHSA-aaaa-bbbb-cccc', 'high', '>= 44.6.0, < 44.13.3')];
    expect(await found('44.13.2', { own, list: out('44.13.3', 13) })).toMatchObject([{ id: 'GHSA-aaaa-bbbb-cccc', refused: false }]);
    const [late, ...rest] = await found('44.13.2', { own, list: out('44.13.3', 15) });
    expect(rest).toEqual([]);
    expect(late).toMatchObject({ package: 'electron', id: 'GHSA-aaaa-bbbb-cccc', refused: true });
    expect(late.text).toMatch(/44\.13\.2.*high.*fixed in 44\.13\.3, out for 15 days.*GHSA-aaaa-bbbb-cccc/);
  });

  it('E6. an advisory that no release of the major fixes is a refusal', async () => {
    const own = [ownAdvisory('GHSA-aaaa-bbbb-cccc', 'critical', '< 45.1.0')];
    expect(await found('44.13.3', { own })).toMatchObject([{ id: 'GHSA-aaaa-bbbb-cccc', refused: true }]);
  });

  it('E7. an advisory for other versions, for another package or below high is no fix missed', async () => {
    const own = [
      ownAdvisory('GHSA-aaaa-bbbb-cccc', 'high', '>= 44.0.0-alpha.1, < 44.9.1'),
      ownAdvisory('GHSA-dddd-eeee-ffff', 'medium', '< 45.1.0'),
      ownAdvisory('GHSA-aaaa-eeee-ffff', 'high', 'v1', { ecosystem: 'actions', name: 'electron/electron/.github/workflows/a.yml' }),
    ];
    expect(await found('44.13.3', { own })).toEqual([]);
  });

  it('E8. an advisory npm has on Electron counts like one of Electron\'s own, once', async () => {
    const npm = { electron: [{ ...advisory('GHSA-aaaa-bbbb-cccc', 'high'), vulnerable_versions: '>=44.0.0-alpha.1 <44.13.3' }] };
    const own = [ownAdvisory('GHSA-aaaa-bbbb-cccc', 'high', '>= 44.0.0-alpha.1, < 44.13.3')];
    write('package-lock.json', lock({ 'node_modules/electron': { version: '44.13.2', dev: true } }));
    for (const options of [{ npm }, { npm, own }]) {
      expect((await check({ ...options, list: out('44.13.3', 13) })).warned).toEqual([expect.stringContaining('GHSA-aaaa-bbbb-cccc')]);
      const said = await refusal(() => check({ ...options, list: out('44.13.3', 15) }));
      expect(said.match(/GHSA-aaaa-bbbb-cccc/g), said).toHaveLength(1);
    }
  });

  it('N3. an empty, unreadable or stopped list, or one without the locked version, is a refusal', async () => {
    for (const list of [[], {}, null, 'soon', [{ version: '44.13.3' }], [{ version: '44.13.3', fullDate: 'soon' }]]) {
      expect(await refusal(() => found('44.13.3', { list })), JSON.stringify(list)).toContain('Electron');
    }
    expect(await refusal(() => found('44.99.0'))).toContain('44.99.0');
    expect(await refusal(() => found('44.13.3', { list: LIST.filter(r => !r.version.startsWith('4')).concat(release('44.13.3', 31)) }))).toContain('31 days');
  });

  it('N4. a clock behind the list is a refusal', async () => {
    expect(await refusal(() => electronFindings({ version: '44.10.0', now: NOW - 58 * DAY, ask: services().ask }))).toContain('clock');
  });

  it('N7. notes or advisories it cannot read are a refusal', async () => {
    for (const answer of [null, {}, { tag_name: 'v44.13.3' }, { tag_name: 'v44.13.3', body: '' }, { tag_name: 'v44.13.3', body: 'Not found' }, { tag_name: 'v44.13.2', body: '# Release Notes for v44.13.2' }]) {
      expect(await refusal(() => found('44.13.2', { rawNotes: answer })), JSON.stringify(answer)).toContain('api.github.com');
    }
    const whole = ownAdvisory('GHSA-aaaa-bbbb-cccc', 'high', '< 1.0.0');
    for (const own of [[], null, {}, 'none', [{}], [{ ...whole, severity: 'severe' }], [{ ...whole, ghsa_id: undefined }], [{ ...whole, vulnerabilities: undefined }]]) {
      expect(await refusal(() => found('44.13.3', { own })), JSON.stringify(own)).toContain('api.github.com');
    }
  });

  it('N8. a month of releases whose notes name no fix is a refusal: they are written another way', async () => {
    const said = await refusal(() => found('44.13.2', { list: out('44.13.3', 31) }));
    expect(said).toContain('44.13.3');
    expect(said).toContain('31 days');
  });
});

describe('covers', () => {
  // [range, a version it covers, one it does not]: each way npm and Electron have written one.
  it.each([
    ['>= 44.6.0, < 44.10.0', '44.9.9', '44.10.0'],
    ['>=44.0.0-alpha.1 <44.9.1', '44.0.0', '44.9.1'],
    ['< 35.7.5 || >= 36.0.0-alpha.1 < 36.8.1', '36.8.0', '35.7.5'],
    ['>= 22.0.0-beta.1 < 22.0.1, >= 23.0.0-alpha.1 < 23.0.1', '23.0.0', '22.0.1'],
    ['42.3.1,42.3.2', '42.3.2', '42.3.3'],
    ['>=9.0.0-beta.0 <=9.3.0 || >=8.0.0-beta.0 <=8.5.1 <= 8', '8.5.1', '8.5.2'],
    ['>= 7.0.0-beta < =7.2.3 || <= 6', '6.9.9', '7.2.4'],
    ['>1.2.0 <=2.0.0-beta.3', '1.2.1', '2.0.0'],
    ['> 1.2.0-beta.3', '1.2.0', '1.1.9'],
    ['<9', '8.99.0', '9.0.0'],
    ['<0.10.0', '0.9.0', '0.10.0'],
  ])('E9. reads %s', (range, inside, outside) => {
    expect(covers(range, inside), `${inside} in ${range}`).toBe(true);
    expect(covers(range, outside), `${outside} in ${range}`).toBe(false);
  });

  it('E9. what it cannot read covers every version', () => {
    for (const range of ['*', '', '~1.2.0', '4f76fff97879ee8f', 'x', undefined, null]) expect(covers(range, '1.2.3'), String(range)).toBe(true);
    expect(covers('< 1.0.0', '1.2.0-beta.1')).toBe(true);
  });
});

describe('the packages', () => {
  it('P1, P4. refuses a high or a critical one, in the app or in an MCP server, and says which, where and why', async () => {
    const said = await refusal(() => check({
      npm: { ws: [advisory('GHSA-aaaa-bbbb-cccc', 'high', 'Of ws')], zod: [advisory('GHSA-dddd-eeee-ffff', 'critical', 'Of zod')] },
    }));
    expect(said).toMatch(/ws 8\.21\.3.*high.*Of ws.*GHSA-aaaa-bbbb-cccc/);
    expect(said).toMatch(/zod 3\.25\.76.*mcp-kanban.*critical.*Of zod.*GHSA-dddd-eeee-ffff/);
  });

  it('P5, A4. warns of one that only builds or tests Tars, with nothing to accept, and refuses for the other alone', async () => {
    const vite = [advisory('GHSA-aaaa-bbbb-cccc', 'critical')];
    const passed = await check({ npm: { vite } });
    expect(passed.accepted).toEqual([]);
    expect(passed.warned).toHaveLength(1);
    expect(passed.warned[0]).toMatch(/vite 8\.3\.5 .*build and tests.*critical.*GHSA-aaaa-bbbb-cccc/);
    const said = await refusal(() => check({ npm: { vite, ws: [advisory('GHSA-dddd-eeee-ffff', 'high')] } }));
    expect(said).toMatch(/ws 8\.21\.3 \(the app\)/);
    // With its version: the refusal also names the list, in a folder of vitest's.
    expect(said).not.toContain('vite 8.3.5');
  });

  it('P6. what the app\'s own code imports ships, with what it depends on, whatever the lock marks', async () => {
    write('package-lock.json', lock({
      'node_modules/electron': { version: '44.13.3', dev: true, dependencies: { 'only-downloads': '^1' } },
      'node_modules/only-downloads': { version: '1.0.0', dev: true },
      'node_modules/styles': { version: '4.0.0', dev: true },
      'node_modules/@scope/tool': { version: '1.0.0', dev: true, dependencies: { deep: '^2' } },
      'node_modules/deep': { version: '2.0.0', dev: true },
      'node_modules/string_decoder': { version: '1.1.1', dev: true },
      'node_modules/vite': { version: '8.3.5', dev: true },
    }));
    write('src/app/globals.css', '@import "styles";');
    write('electron/main.ts', "import { app } from 'electron';\nimport { StringDecoder } from 'string_decoder';\nconst tool = require('@scope/tool/lib/a');");
    // What is built or installed is not what is written: only the sources say what is imported.
    write('electron/dist/main.js', "require('vite')");
    write('mcp-kanban/node_modules/a/index.js', "require('vite')");
    const names = ['styles', '@scope/tool', 'deep', 'vite', 'string_decoder', 'only-downloads'];
    const said = await refusal(() => check({ npm: Object.fromEntries(names.map(name => [name, [advisory('GHSA-aaaa-bbbb-cccc', 'high')]])) }));
    for (const name of names.slice(0, 3)) expect(said).toContain(`- ${name} `);
    for (const name of names.slice(3)) expect(said, 'a build tool, or Node\'s own module').not.toContain(`- ${name} `);
  });

  it('P7. judges a package by the copies the advisory covers', async () => {
    write('package-lock.json', lock({
      'node_modules/electron': { version: '44.13.3', dev: true },
      'node_modules/ws': { version: '8.21.3' },
      'node_modules/vite/node_modules/ws': { version: '7.5.0', dev: true },
    }));
    const upTo = (range: string) => ({ npm: { ws: [{ ...advisory('GHSA-aaaa-bbbb-cccc', 'high'), vulnerable_versions: range }] } });
    expect((await check(upTo('<8.0.0'))).warned).toEqual([expect.stringMatching(/ws 7\.5\.0 \(build and tests\): high/)]);
    expect(await refusal(() => check(upTo('>=8.0.0 <9')))).toMatch(/ws 8\.21\.3 \(the app\): high/);
    expect(await refusal(() => check(upTo('<9')))).toContain('ws 8.21.3');
    expect(await refusal(() => check(upTo('<1.0.0'))), 'npm says one is covered').toContain('ws 8.21.3');
  });

  it('P8. warns once for each build tool, and refuses for each advisory on what ships', async () => {
    const two = [advisory('GHSA-aaaa-bbbb-cccc', 'high'), advisory('GHSA-dddd-eeee-ffff', 'critical')];
    const { warned } = await check({ npm: { vite: two } });
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain('GHSA-aaaa-bbbb-cccc, and 1 more on vite');
    expect((await refusal(() => check({ npm: { ws: two } }))).match(/- ws /g)).toHaveLength(2);
  });

  it('P2. passes a moderate and a low one', async () => {
    const passed = await check({ npm: { ws: [advisory('GHSA-aaaa-bbbb-cccc', 'moderate'), advisory('GHSA-dddd-eeee-ffff', 'low')] } });
    expect(passed).toMatchObject({ electron: '44.13.3', accepted: [], warned: [] });
    expect(Date.parse(passed.at)).toBe(NOW);
  });

  it('P3. asks about every version of a package, and about the package a folder really holds', async () => {
    write('mcp-kanban/package-lock.json', lock({
      'node_modules/ws': { version: '7.5.0' },
      'node_modules/a/node_modules/@scope/b': { version: '1.0.0' },
      'node_modules/short': { name: 'the-real-name', version: '2.0.0' },
    }));
    const { ask, asked } = services();
    await checkFreshness({ root, list, now: NOW, ask });
    const body = asked.map(a => a.body as Record<string, string[]> | undefined).find(b => b && 'ws' in b)!;
    expect([...body.ws].sort()).toEqual(['7.5.0', '8.21.3']);
    expect(body['@scope/b']).toEqual(['1.0.0']);
    expect(body['the-real-name']).toEqual(['2.0.0']);
    expect(body).not.toHaveProperty('short');
    expect(body, 'our own package is not npm\'s business').not.toHaveProperty('tars');
  });

  it('N2. npm answering nothing to everything is a refusal', async () => {
    expect(await refusal(() => check({ canary: {} }))).toContain('registry.npmjs.org');
    expect(await refusal(() => check({ canary: { minimist: [] } }))).toContain('registry.npmjs.org');
  });

  it('N5. an answer it cannot read whole is a refusal', async () => {
    const packages = lockedPackages(root);
    for (const answer of [
      null, [], 'nothing',
      { ws: 'high' },
      { ws: [advisory('GHSA-aaaa-bbbb-cccc', 'severe')] },
      { ws: [{ severity: 'high', title: 'no address' }] },
      { 'never-asked': [advisory('GHSA-aaaa-bbbb-cccc', 'high')] },
    ]) {
      expect(await refusal(() => advisoryFindings({ packages, answer })), JSON.stringify(answer)).toContain('registry.npmjs.org');
    }
  });

  it('N6. a missing or unreadable lock, or a package without a version, is a refusal', async () => {
    fs.rmSync(path.join(root, 'mcp-kanban', 'package-lock.json'));
    expect(await refusal(() => check())).toContain('mcp-kanban');
    write('mcp-kanban/package-lock.json', '{');
    expect(await refusal(() => check())).toContain('mcp-kanban');
    write('mcp-kanban/package-lock.json', { lockfileVersion: 1, dependencies: { zod: { version: '3.25.76' } } });
    expect(await refusal(() => check())).toContain('mcp-kanban');
    write('mcp-kanban/package-lock.json', lock({ 'node_modules/zod': {} }));
    expect(await refusal(() => check())).toContain('zod');
    write('mcp-kanban/package-lock.json', lock({}));
    write('package-lock.json', lock({ 'node_modules/ws': { version: '8.21.3' } }));
    expect(await refusal(() => check())).toContain('electron');
  });
});

describe('accepted for a while', () => {
  const HIGH = { ws: [advisory('GHSA-aaaa-bbbb-cccc', 'high'), advisory('GHSA-dddd-eeee-ffff', 'high')] };
  const both = ['GHSA-aaaa-bbbb-cccc', 'GHSA-dddd-eeee-ffff'];
  const accept = (...entries: unknown[]) => fs.writeFileSync(list, JSON.stringify(entries));
  /** What the Audit wrote about it, beside the list. */
  let review: string;
  /** A whole entry, but for what a case changes. */
  const entry = (over: Record<string, unknown> = {}) =>
    ({ package: 'ws', version: '8.21.3', ids: both, reason: 'a reason of ours', until: '2027-01-15', signedBy: 'the Audit of ours', review, ...over });
  const electronAt = (version: string) => write('package-lock.json', lock({ 'node_modules/electron': { version, dev: true } }));

  beforeEach(() => {
    review = path.join(path.dirname(list), 'review.md');
    fs.writeFileSync(review, 'It can wait.\n');
  });

  it('A1, A4, A7. passes with what is accepted, and says until when, why, and who signed it where', async () => {
    accept(entry());
    const passed = await check({ npm: HIGH });
    expect(passed.accepted).toHaveLength(2);
    for (const [i, id] of both.entries()) {
      for (const part of ['ws 8.21.3', id, '2027-01-15', 'a reason of ours', 'the Audit of ours', review]) expect(passed.accepted[i]).toContain(part);
    }
  });

  it('A1. accepting one advisory hides no other, on that package or elsewhere', async () => {
    accept(entry({ ids: both.slice(0, 1) }));
    const said = await refusal(() => check({ npm: { ...HIGH, zod: [advisory('GHSA-aaaa-bbbb-cccc', 'high')] } }));
    expect(said).toContain('GHSA-dddd-eeee-ffff');
    expect(said).toContain('zod');
    expect(said).not.toMatch(/ws .*GHSA-aaaa-bbbb-cccc/);
  });

  it('A2. it ends with its day, which is at most 60 days away', async () => {
    accept(entry({ until: '2026-12-25' }));
    expect((await check({ npm: HIGH })).accepted).toHaveLength(2);
    // Over for one day, on a package that ships.
    accept(entry({ until: '2026-12-24' }));
    const said = await refusal(() => check({ npm: HIGH }));
    expect(said).toContain('GHSA-aaaa-bbbb-cccc');
    expect(said).toContain('2026-12-24');
    accept(entry({ until: '2027-02-23' }));
    expect((await check({ npm: HIGH })).accepted).toHaveLength(2);
    accept(entry({ until: '2027-02-24' }));
    expect(await refusal(() => check({ npm: HIGH }))).toContain('60 days');
  });

  it('A9. counts for the version it names and no other', async () => {
    accept(entry({ version: '8.21.2' }));
    const said = await refusal(() => check({ npm: HIGH }));
    expect(said).toContain('GHSA-aaaa-bbbb-cccc');
    expect(said).toContain('ws 8.21.2 until 2027-01-15');
  });

  it('A9. each version that ships needs its own, and one that only builds needs none', async () => {
    write('package-lock.json', lock({
      'node_modules/electron': { version: '44.13.3', dev: true },
      'node_modules/ws': { version: '8.21.3' },
      'node_modules/vite/node_modules/ws': { version: '6.0.0', dev: true },
    }));
    accept(entry());
    expect((await check({ npm: HIGH })).accepted).toHaveLength(2);
    write('mcp-kanban/package-lock.json', lock({ 'node_modules/ws': { version: '7.5.0' } }));
    expect(await refusal(() => check({ npm: HIGH }))).toContain('ws 8.21.3 until 2027-01-15');
    accept(entry(), entry({ version: '7.5.0', reason: 'another reason', until: '2027-01-10' }));
    const [first] = (await check({ npm: HIGH })).accepted;
    for (const part of ['a reason of ours', 'another reason', '2027-01-15', '2027-01-10']) expect(first).toContain(part);
  });

  it('A10. an Electron that misses a fix is accepted by the release that has it, and a later one still refuses', async () => {
    electronAt('44.10.0');
    const late = { notes: { '44.10.1': BACKPORTS } };
    expect(await refusal(() => check(late))).toContain('electron 44.10.0');
    accept(entry({ package: 'electron', version: '44.10.0', ids: ['44.10.1'], until: '2027-01-10' }));
    expect((await check(late)).accepted).toEqual([expect.stringMatching(/44\.10\.1.*2027-01-10.*a reason of ours/)]);

    const more = { notes: { ...late.notes, '44.13.2': BACKPORTS } };
    expect((await check(more)).warned, 'out for 13 days: said, and not refused yet').toEqual([expect.stringContaining('44.13.2, out for 13 days')]);
    const said = await refusal(() => check({ ...more, list: out('44.13.2', 15) }));
    expect(said).toContain('that are in 44.13.2');
    expect(said).not.toContain('that are in 44.10.1');
  });

  it('A10. a major Electron no longer follows is accepted by name, which hides no advisory on it', async () => {
    electronAt('42.9.0');
    expect(await refusal(() => check())).toContain('no longer 42');
    accept(entry({ package: 'electron', version: '42.9.0', ids: ['unsupported'], until: '2027-01-10' }));
    expect((await check()).accepted).toEqual([expect.stringContaining('no longer 42')]);
    const said = await refusal(() => check({ own: [ownAdvisory('GHSA-aaaa-bbbb-cccc', 'high', '< 45.1.0')] }));
    expect(said).toContain('GHSA-aaaa-bbbb-cccc');
    expect(said).not.toContain('no longer 42');
  });

  it('A10. for Electron it ends at most 30 days away, used or not', async () => {
    accept(entry({ package: 'electron', version: '44.13.3', ids: ['unsupported'], until: '2027-01-24' }));
    expect((await check()).accepted).toEqual([]);
    accept(entry({ package: 'electron', version: '44.13.3', ids: ['unsupported'], until: '2027-01-25' }));
    expect(await refusal(() => check())).toContain('30 days');
  });

  it('A7. a refusal does not say the reason of one that ended, nor of one too long', async () => {
    for (const until of ['2026-12-24', '2027-02-24']) {
      accept(entry({ until }));
      const said = await refusal(() => check({ npm: HIGH }));
      expect(said).not.toMatch(/^not refused/);
      expect(said).not.toContain('a reason of ours');
    }
  });

  it('A5. no list is a refusal that says where it looked, with nothing to accept too', async () => {
    fs.rmSync(list);
    for (const npm of [{}, HIGH]) {
      const said = await refusal(() => check({ npm }));
      expect(said).toContain('no private list');
      expect(said).toContain(list);
    }
  });

  it('A5. the list is the one TARS_RELEASE_EXCEPTIONS names, else the one in ~/.tars-private', async () => {
    const before = { ...process.env };
    try {
      accept(entry());
      process.env.TARS_RELEASE_EXCEPTIONS = list;
      expect((await checkFreshness({ root, now: NOW, ask: services({ npm: HIGH }).ask })).accepted).toHaveLength(2);
      delete process.env.TARS_RELEASE_EXCEPTIONS;
      process.env.HOME = process.env.USERPROFILE = root;
      expect(await refusal(() => checkFreshness({ root, now: NOW, ask: services().ask }))).toContain(path.join(root, '.tars-private', 'release-exceptions.json'));
    } finally {
      for (const name of ['TARS_RELEASE_EXCEPTIONS', 'HOME', 'USERPROFILE']) {
        if (before[name] === undefined) delete process.env[name];
        else process.env[name] = before[name];
      }
    }
  });

  it('A6. a list in the repository accepts nothing', async () => {
    write('scripts/release-exceptions.json', [entry()]);
    expect(await refusal(() => check({ npm: HIGH }))).toContain('GHSA-aaaa-bbbb-cccc');
  });

  it('A3, A8. a list or an entry it cannot read, or that lacks a field, is a refusal, with nothing to accept too', async () => {
    for (const text of ['', '[', '{"ws":true}', 'null']) {
      fs.writeFileSync(list, text);
      expect(await refusal(() => check()), text).toContain('release-exceptions.json');
    }
    fs.rmSync(list);
    fs.mkdirSync(list);
    expect(await refusal(() => check())).toMatch(/release-exceptions\.json cannot be read/);
    fs.rmdirSync(list);
    for (const broken of [
      { package: '' }, { ids: [] }, { ids: 'all' }, { ids: [''] }, { reason: ' ' }, { reason: undefined },
      { until: 'soon' }, { until: '2027-02-31' }, { until: undefined },
      { version: undefined }, { version: '' }, { version: '*' }, { version: '^8.21.3' }, { version: '8.21' }, { version: '8.21.3 || 9.0.0' },
      { signedBy: undefined }, { signedBy: ' ' }, { review: undefined }, { review: 'review.md' },
    ]) {
      accept(entry(broken));
      const said = await refusal(() => check());
      expect(said, JSON.stringify(broken)).toContain('entry 1 of ');
      expect(said).not.toContain('a reason of ours');
    }
  });

  it('A8. the review of the Audit is a file that is there and says something', async () => {
    const empty = path.join(path.dirname(list), 'empty.md');
    fs.writeFileSync(empty, ' \n');
    for (const at of [path.join(path.dirname(list), 'gone.md'), empty, path.dirname(list)]) {
      accept(entry({ review: at }));
      expect(await refusal(() => check({ npm: HIGH })), at).toContain(at);
    }
  });

  it('R2. gives the first day one of those it used ends, and none when it used none', async () => {
    accept(entry({ ids: both.slice(0, 1) }), entry({ ids: both.slice(1), until: '2027-01-02' }), entry({ package: 'zod', version: '3.25.76', until: '2026-12-26' }));
    expect((await check({ npm: HIGH })).until).toBe('2027-01-02');
    expect((await check()).until).toBeUndefined();
  });
});

describe('N1. a service that does not answer', () => {
  let server: http.Server;
  let url: string;
  let answer: (req: http.IncomingMessage, res: http.ServerResponse) => void;
  beforeEach(async () => {
    server = http.createServer((req, res) => answer(req, res));
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/list.json`;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
  });

  it('gives what the service answered, and sends what it is asked', async () => {
    let got = '';
    answer = (req, res) => {
      req.on('data', chunk => { got += chunk; });
      req.on('end', () => res.end(JSON.stringify({ method: req.method, type: req.headers['content-type'] })));
    };
    expect(await askJson(url)).toMatchObject({ method: 'GET' });
    expect(await askJson(url, { body: { ws: ['1.0.0'] } })).toEqual({ method: 'POST', type: 'application/json' });
    expect(got).toBe('{"ws":["1.0.0"]}');
  });

  it('refuses an error, a page, and a port nobody holds', async () => {
    answer = (_req, res) => { res.statusCode = 503; res.end('{}'); };
    expect(await refusal(() => askJson(url))).toContain('503');
    answer = (_req, res) => res.end('<html>sign in</html>');
    expect(await refusal(() => askJson(url))).toContain('127.0.0.1');
    const gone = url;
    await new Promise(done => server.close(done));
    expect(await refusal(() => askJson(gone))).toContain('127.0.0.1');
    server = http.createServer();
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  });

  it('refuses one that never answers, or stops half way', async () => {
    answer = () => undefined;
    expect(await refusal(() => askJson(url, { timeoutMs: 200 }))).toContain('127.0.0.1');
    answer = (_req, res) => { res.write('{"a":'); };
    expect(await refusal(() => askJson(url, { timeoutMs: 200 }))).toContain('127.0.0.1');
  });
});

describe('R1. a build tried, then published', () => {
  it('passes for 7 days after its check, and no longer', async () => {
    expect(() => stillFresh({ at: daysAgo(0) }, NOW)).not.toThrow();
    expect(() => stillFresh({ at: daysAgo(7) }, NOW)).not.toThrow();
    expect(await refusal(() => stillFresh({ at: daysAgo(8) }, NOW))).toContain('8 days');
  });
  it('R2. passes through the last day of what was accepted, and no longer', async () => {
    const fresh = { at: daysAgo(3), accepted: ['ws 8.21.3: accepted'], until: '2026-12-25' };
    expect(() => stillFresh(fresh, NOW)).not.toThrow();
    expect(await refusal(() => stillFresh({ ...fresh, until: '2026-12-24' }, NOW))).toContain('2026-12-24');
    for (const until of [undefined, 'soon']) expect(await refusal(() => stillFresh({ ...fresh, until }, NOW)), String(until)).toContain('build again');
    expect(() => stillFresh({ at: daysAgo(3), accepted: [] }, NOW)).not.toThrow();
  });
  it('refuses a build with no check, or a date it cannot believe', async () => {
    for (const fresh of [undefined, null, {}, { at: 'soon' }, { at: daysAgo(-1) }]) {
      expect(await refusal(() => stillFresh(fresh, NOW)), JSON.stringify(fresh)).toContain('build again');
    }
  });
});
