import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AddressInfo } from 'node:net';
import { advisoryFindings, askJson, checkFreshness, electronFindings, lockedPackages, stillFresh } from '../../scripts/release-freshness.mjs';
import { Refusal } from '../../scripts/mac-signing.mjs';

/**
 * What a version of Tars goes out with is recent enough (scripts/release-freshness.mjs): the Electron it locks, and the
 * packages npm has a high or critical advisory for. `npm run check:freshness` asks at the start of a version, and
 * `npm run release` asks again before it builds.
 *
 * No test reaches the network: the two services are stand-ins given as `ask`, and askJson talks to a server of the test.
 *
 * How it can fail, written before the code (25/12):
 * Electron:
 * E1. An Electron with a newer release of its own major, out for more than 14 days, passes.
 * E2. The days are counted from the newest release, not from the first one missed: a major released every week would
 *     never be late.
 * E3. The newest of its major is refused, or one behind for 14 days or less is.
 * E4. A pre-release or another major counts as the release missed; or versions are compared as text (44.9.1, 44.10.0).
 * E5. A major Electron no longer follows (not one of its three newest) passes, being the newest of that major.
 * Packages:
 * P1. A high or critical advisory passes, in the app's lock or in an MCP server's.
 * P2. A moderate or low one refuses the version.
 * P3. A package held twice at two versions is asked about at one only; a renamed one is asked by its folder's name.
 * P4. What is refused does not say the package, its version, where it is, or the advisory.
 * No answer, which is a refusal and never a pass:
 * N1. A service that is down, answers an error, a page, or nothing before the delay.
 * N2. npm answers "nothing" to everything: `{}` is also what a clean lock gets. A package known to have an advisory is
 *     asked about each time, and its advisory must come back.
 * N3. Electron's list is empty, unreadable, does not hold the locked version, or stopped long ago.
 * N4. This computer's clock is behind the list: every release looks recent.
 * N5. An advisory with a severity or an address this does not know is skipped.
 * N6. A lock is missing or unreadable, or a package in it has no version, and the rest is taken for the whole.
 * Accepted for a while, in a list kept outside the repository (~/.tars-private/release-exceptions.json, as check:names
 * keeps its own), which is public:
 * A1. An accepted advisory still refuses; or accepting one on a package hides another on the same package.
 * A2. One accepted until a day that has passed still counts; or one is accepted for ever.
 * A3. A file that cannot be read, or an entry without its reason, counts as accepting nothing, or everything.
 * A4. What was accepted is not said.
 * A5. The list is missing, and that reads as nothing to accept: a version prepared on another computer would be refused
 *     for what is accepted, or worse, checked by a rule nobody sees is gone. It is a refusal, which says where it looks.
 * A6. A list in the repository is read: what we accept, and why, would be published.
 * A7. The reason written in the list reaches the screen, on a pass, a refusal or a broken entry.
 * The build tried, then published:
 * R1. A build made without the check, or more than 7 days after it, or with a date in the future, is published.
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

/** The two services: Electron's list, and npm, which knows the canary and what a case adds. */
function services({ list = LIST as unknown, npm = {} as Record<string, unknown>, canary = KNOWN as unknown } = {}) {
  const asked: Array<{ url: string; body?: unknown }> = [];
  const ask = async (url: string, options: { body?: unknown } = {}) => {
    asked.push({ url, body: options.body });
    if (url.includes('electronjs.org')) return list;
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

/** The refusal of a check, or what it returned instead. */
async function refusal(run: () => unknown): Promise<string> {
  try {
    return `not refused: ${JSON.stringify(await run())}`;
  } catch (err) {
    expect(err).toBeInstanceOf(Refusal);
    return (err as Error).message;
  }
}
const check = (options: Parameters<typeof services>[0] = {}) => checkFreshness({ root, list, now: NOW, ask: services(options).ask });

describe('Electron', () => {
  const found = (version: string, list: unknown = LIST) => electronFindings({ version, releases: list, now: NOW });

  it('E1, E2. refuses one whose first missed release is more than 14 days old, and says both', () => {
    const [late, ...rest] = found('44.10.0');
    expect(rest).toEqual([]);
    expect(late).toMatchObject({ package: 'electron', id: 'behind' });
    expect(late.text).toContain('44.10.1');
    expect(late.text).toContain('56 days ago');
    expect(late.text).toContain('44.13.3');
  });

  it('E3. passes the newest of its major, and one behind for 14 days or less', () => {
    expect(found('44.13.3')).toEqual([]);
    expect(found('44.13.2')).toEqual([]);
    expect(found('44.13.2', LIST.map(r => (r.version === '44.13.3' ? release('44.13.3', 14) : r)))).toEqual([]);
    expect(found('44.13.2', LIST.map(r => (r.version === '44.13.3' ? release('44.13.3', 15) : r)))).toHaveLength(1);
  });

  it('E4. counts neither a pre-release nor another major, and reads versions as numbers', () => {
    // 44.13.3-beta.1 has been out for 60 days and 45.8.2 is newer: neither is a release 44.13.2 missed.
    expect(found('44.13.2')).toEqual([]);
    // As text, 44.9.1 would be newer than 44.10.0 and miss nothing.
    expect(found('44.9.1')[0].text).toContain('44.10.0');
  });

  it('E5. refuses a major Electron no longer follows, the newest of it included', () => {
    expect(found('43.9.0')).toEqual([]);
    expect(found('42.9.0').map(f => f.id)).toEqual(['unsupported']);
  });

  it('N3. an empty, unreadable or stopped list, or one without the locked version, is a refusal', async () => {
    for (const list of [[], {}, null, 'soon', [{ version: '44.13.3' }], [{ version: '44.13.3', fullDate: 'soon' }]]) {
      expect(await refusal(() => found('44.13.3', list)), JSON.stringify(list)).toContain('Electron');
    }
    expect(await refusal(() => found('44.99.0'))).toContain('44.99.0');
    expect(await refusal(() => found('44.13.3', LIST.filter(r => !r.version.startsWith('4')).concat(release('44.13.3', 31))))).toContain('31 days');
  });

  it('N4. a clock behind the list is a refusal', async () => {
    expect(await refusal(() => electronFindings({ version: '44.10.0', releases: LIST, now: NOW - 58 * DAY }))).toContain('clock');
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

  it('P1. says apart what the app holds and what only builds or tests it, and refuses both', async () => {
    const said = await refusal(() => check({ npm: { vite: [advisory('GHSA-aaaa-bbbb-cccc', 'critical')], ws: [advisory('GHSA-dddd-eeee-ffff', 'high')] } }));
    expect(said).toMatch(/vite 8\.3\.5 .*build and tests/);
    expect(said).not.toMatch(/ws 8\.21\.3 .*build and tests/);
  });

  it('P2. passes a moderate and a low one', async () => {
    const passed = await check({ npm: { ws: [advisory('GHSA-aaaa-bbbb-cccc', 'moderate'), advisory('GHSA-dddd-eeee-ffff', 'low')] } });
    expect(passed).toMatchObject({ electron: '44.13.3', accepted: [] });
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

  it('A1, A4, A7. passes with what is accepted, and says it without its reason', async () => {
    accept({ package: 'ws', ids: both, reason: 'a reason of ours', until: '2027-01-15' });
    const passed = await check({ npm: HIGH });
    expect(passed.accepted).toHaveLength(2);
    expect(passed.accepted[0]).toContain('ws 8.21.3');
    expect(passed.accepted[0]).toContain('2027-01-15');
    expect(JSON.stringify(passed)).not.toContain('a reason of ours');
  });

  it('A1. accepting one advisory hides no other, on that package or elsewhere', async () => {
    accept({ package: 'ws', ids: both.slice(0, 1), reason: 'r', until: '2027-01-15' });
    const said = await refusal(() => check({ npm: { ...HIGH, zod: [advisory('GHSA-aaaa-bbbb-cccc', 'high')] } }));
    expect(said).toContain('GHSA-dddd-eeee-ffff');
    expect(said).toContain('zod');
    expect(said).not.toMatch(/ws .*GHSA-aaaa-bbbb-cccc/);
  });

  it('A1. an Electron that is behind can be accepted the same way', async () => {
    write('package-lock.json', lock({ 'node_modules/electron': { version: '44.10.0', dev: true } }));
    expect(await refusal(() => check())).toContain('electron 44.10.0');
    accept({ package: 'electron', ids: ['behind'], reason: 'r', until: '2026-12-26' });
    expect((await check()).accepted).toHaveLength(1);
  });

  it('A2. it ends with its day, which is at most 60 days away', async () => {
    accept({ package: 'ws', ids: both, reason: 'r', until: '2026-12-25' });
    expect((await check({ npm: HIGH })).accepted).toHaveLength(2);
    accept({ package: 'ws', ids: both, reason: 'r', until: '2026-12-24' });
    const said = await refusal(() => check({ npm: HIGH }));
    expect(said).toContain('GHSA-aaaa-bbbb-cccc');
    expect(said).toContain('2026-12-24');
    accept({ package: 'ws', ids: both, reason: 'r', until: '2099-01-01' });
    expect(await refusal(() => check({ npm: HIGH }))).toContain('60 days');
  });

  it('A7. a refusal says neither the reason of one that ended, nor of one too long', async () => {
    for (const until of ['2026-12-24', '2027-02-24']) {
      accept({ package: 'ws', ids: both, reason: 'a reason of ours', until });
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
      accept({ package: 'ws', ids: both, reason: 'r', until: '2027-01-15' });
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
    write('scripts/release-exceptions.json', [{ package: 'ws', ids: both, reason: 'r', until: '2027-01-15' }]);
    expect(await refusal(() => check({ npm: HIGH }))).toContain('GHSA-aaaa-bbbb-cccc');
  });

  it('A3. a list or an entry it cannot read is a refusal, with nothing to accept too', async () => {
    for (const text of ['', '[', '{"ws":true}', 'null']) {
      fs.writeFileSync(list, text);
      expect(await refusal(() => check()), text).toContain('release-exceptions.json');
    }
    fs.rmSync(list);
    fs.mkdirSync(list);
    expect(await refusal(() => check())).toMatch(/release-exceptions\.json cannot be read/);
    fs.rmdirSync(list);
    const whole = { package: 'ws', ids: both, reason: 'a reason of ours', until: '2027-01-15' };
    for (const broken of [{ package: '' }, { ids: [] }, { ids: 'all' }, { ids: [''] }, { reason: ' ' }, { until: 'soon' }, { until: '2027-02-31' }, { until: undefined }]) {
      accept({ ...whole, ...broken });
      const said = await refusal(() => check());
      expect(said, JSON.stringify(broken)).toContain('release-exceptions.json');
      expect(said).not.toContain('a reason of ours');
    }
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
  it('refuses a build with no check, or a date it cannot believe', async () => {
    for (const fresh of [undefined, null, {}, { at: 'soon' }, { at: daysAgo(-1) }]) {
      expect(await refusal(() => stillFresh(fresh, NOW)), JSON.stringify(fresh)).toContain('build again');
    }
  });
});
