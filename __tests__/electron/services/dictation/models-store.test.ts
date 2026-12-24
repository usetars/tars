import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Download, DownloadAsk } from '../../../../electron/host/engine-host';
import { createModelsStore, KEEP_FREE_BYTES, type DictationModelState, type ModelsStore, type ModelsStoreDeps } from '../../../../electron/services/dictation/models-store';
import type { CatalogEntry } from '../../../../electron/services/dictation/catalog';
import { canSymlink, SYMLINK_SKIP_REASON } from '../../../setup/symlink-privilege';

/**
 * The dictation models on the disk (electron/services/dictation/models-store.ts): a model of the catalog fetched file by
 * file into `<root>/<id>.partial/`, taken up again where it stopped, each file checked, the folder put in place in one
 * step; and Cancel, Remove, Repair. Against a server of the test's own on 127.0.0.1: no model, and nothing leaves here.
 *
 * How it fails, written before the code:
 * D1. Without the room (what is left to fetch, and what Tars keeps free), it starts anyway, or refuses after a request,
 *     or does not say both numbers; or the list does not say it before the click.
 * D2. A dropped connection starts the file over, or goes on from a partial file it did not read again: a changed one is
 *     then taken for good.
 * D3. The whole file, answered to a request for its end, is added to the partial one.
 * D4. A partial file as long as the file is fetched again, or taken without its hash; a longer one is kept; a server that
 *     refuses the range ends it.
 * D5. A piece that starts elsewhere than asked is added.
 * D6. More bytes than the catalog says are written.
 * D7. A body that ends early is taken for the file.
 * D8. A redirect to http, a sixth one, or one from the web to this computer, is followed. (One to another https host is:
 *     both hosts hand their files to others. What holds the bytes is the hash, not the host.)
 * D9. A refusal (403, 404, 410) is asked again; a busy server (429, 5xx) or a drop is not, or is without end. Three more
 *     tries, 1, 4 and 16 s apart, then paused.
 * D10. A file with another hash is kept, or the model is put in place with it.
 * D11. A full disk keeps the file it was writing, or drops the ones already checked.
 * D12. Cancel leaves the request going or the files there; with nothing going, it throws.
 * D13. A second download starts beside the first, or its refusal does not say why.
 * D14. After a quit the model reads as nothing, or starts from 0.
 * D15. Download on an installed model fetches it again.
 * D16. The last step refused (another program holds a file) loses what was fetched, or fetches it again next time.
 * D17. A link is written through: the models folder, the model's, its partial one, a file's name, before the first byte
 *      or between two files; or a second name of another file (a hard link).
 * D18. Remove leaves files of the model, or takes one that Tars did not download; or a download after that destroys it.
 * D19. Remove during a download does anything but stop it and remove it.
 * D20. The record beside the files (manifest.json) changes what is decided.
 * D21. A missing file or another size reads as installed; Repair fetches more than the bad files, or misses one of the
 *      right size with other bytes.
 * D22. Progress comes more than 4 times a second, goes down, or ends elsewhere than at the size the list says.
 * D23. A host that names another sha256 is asked for the body; the right one is refused for its quotes; another kind of
 *      mark (40 hex) is taken for one.
 * D24. The folder is not written down after the last step on macOS and Linux, or that is tried on Windows.
 * D25. The models can be put where agents are handed.
 * D26. An id the catalog does not hold is acted on, or an answer names a path, a code or an address.
 * D27. A server that says nothing more keeps the download going for ever.
 * D28. The voice detector is fetched with each model, stays after the last one, goes while another needs it; or a model
 *      without it reads as installed.
 * D29. Remove says it is done while a file could not be removed.
 * D30. A repair that fails reads as a failed download, or loses the good files.
 * D31. A download taken up again is said to be at 0 while what came is read again.
 * D32. A repair cancelled before it found anything wrong marks a good model as damaged, or forgets what was known; one
 *      cancelled after it found a changed file, while it reads the others, leaves the model as installed.
 * D33. A Cancel that lands just before the wait of another try is not heard, and waits with it.
 * D34. A partial file that cannot be removed ends a download that another try would have finished.
 */

const bytes = (seed: number, size: number) => {
  const out = Buffer.alloc(size);
  let x = seed * 2654435761 >>> 0;
  for (let i = 0; i < size; i++) { x = (Math.imul(x, 1664525) + 1013904223) >>> 0; out[i] = x >>> 24; }
  return out;
};
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

const BODY: Record<string, Buffer> = {
  'v.bin': bytes(9, 1000), 'a.bin': bytes(1, 200_000), 'b.bin': bytes(2, 300_000), 'c.bin': bytes(3, 1500), 'd.bin': bytes(4, 5000),
};
const TOTAL = 501_500;

interface Asked { file: string; range: string | null; status: number }
/** What the server does with a file, once per element, then serves it well. */
type Trick = { status?: number; dropAt?: number; cutAt?: number; ignoreRange?: true; badRange?: true; body?: Buffer; hang?: true; before?: () => void };

let server: http.Server;
let port: number;
let asked: Asked[];
let tricks: Record<string, Trick[]>;
let dir: string;
let root: string;
let said: { id: string; state: DictationModelState }[];
let waits: number[];
const stores: ModelsStore[] = [];

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-dictation-store-'));
  root = path.join(dir, 'profile', 'dictation-models');
  fs.mkdirSync(path.dirname(root));
  asked = []; tricks = {}; said = []; waits = [];
  server = http.createServer((req, res) => {
    const file = req.url!.slice(1);
    const trick = tricks[file]?.shift() ?? {};
    const range = req.headers.range ?? null;
    trick.before?.();
    const whole = trick.body ?? BODY[file];
    const from = range && !trick.ignoreRange ? Number(/^bytes=(\d+)-$/.exec(range)![1]) : 0;
    const status = trick.status ?? (range && !trick.ignoreRange ? 206 : 200);
    asked.push({ file, range, status });
    if (status >= 300) { res.writeHead(status); res.end('no'); return; }
    const body = whole.subarray(from, trick.cutAt ?? whole.length);
    res.writeHead(status, status === 206 ? { 'content-range': `bytes ${trick.badRange ? from + 1 : from}-${whole.length - 1}/${whole.length}` } : {});
    if (trick.hang) { res.write(body.subarray(0, 100)); return; }
    if (trick.dropAt !== undefined) { res.write(body.subarray(0, trick.dropAt), () => setTimeout(() => res.destroy(), 20)); return; }
    res.end(body);
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  port = (server.address() as AddressInfo).port;
});

afterEach(async () => {
  for (const s of stores.splice(0)) await s.stop();
  server.closeAllConnections();
  await new Promise(done => server.close(done));
  fs.rmSync(dir, { recursive: true, force: true });
});

/** The host's `download` over node:http, for this test's server: no redirect comes from it. */
const overHttp = (url: string, { headers, signal }: DownloadAsk): Promise<Download> => new Promise((resolve, reject) => {
  const req = http.get(url, { headers, signal, agent: false }, (res) => {
    res.on('error', () => {});
    resolve({ status: res.statusCode!, headers: res.headers as Record<string, string>, body: res });
  });
  req.on('error', reject);
});

const fileOf = (name: string, role: string) => ({ name, role, url: `http://127.0.0.1:${port}/${name}`, size: BODY[name].length, sha256: sha(BODY[name]) });
const entry = (id: string, name: string, files: [string, string][], over: object = {}): CatalogEntry => ({
  id, name, engine: 'e2e-echo', revision: 'r', languages: ['en'], license: 'MIT', attribution: 'its author', vad: 'vad',
  files: files.map(([f, role]) => fileOf(f, role)), totalBytes: files.reduce((n, [f]) => n + BODY[f].length, 0), ...over,
}) as CatalogEntry;
const catalog = () => [
  entry('vad', 'Detector', [['v.bin', 'vad']], { engine: 'vad', vad: undefined, languages: [] }),
  entry('one', 'Model One', [['a.bin', 'encoder'], ['b.bin', 'decoder'], ['c.bin', 'tokens']]),
  entry('two', 'Model Two', [['d.bin', 'encoder']]),
];

function store(over: Partial<ModelsStoreDeps> = {}): ModelsStore {
  const s = createModelsStore({
    root, notUnder: path.join(dir, 'handed'), catalog: catalog(), download: overHttp, freeBytes: () => 1e12,
    say: (id, state) => { said.push({ id, state }); }, wait: async (ms) => { waits.push(ms); }, ...over,
  });
  stores.push(s);
  return s;
}
const stateOf = (s: ModelsStore, id = 'one') => s.list().find(m => m.id === id)!.state;
const at = (...p: string[]) => path.join(root, ...p);
const names = (d: string) => (fs.existsSync(d) ? fs.readdirSync(d).sort() : null);
const requests = (file: string) => asked.filter(a => a.file === file);
/** Asks for it, and waits for its end. */
async function fetched(s: ModelsStore, id = 'one'): Promise<DictationModelState> {
  expect(s.download(id)).toEqual({ ok: true });
  await s.settled();
  return stateOf(s, id);
}
function expectInstalled(id = 'one', files = ['a.bin', 'b.bin', 'c.bin']): void {
  expect(names(at(id))).toEqual([...files, 'manifest.json'].sort());
  for (const f of files) expect(sha(fs.readFileSync(at(id, f))), f).toBe(sha(BODY[f]));
  expect(names(at(`${id}.partial`))).toBeNull();
}
function plant(folder: string, files: Record<string, Buffer | string>): void {
  fs.mkdirSync(at(folder), { recursive: true });
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(at(folder, name), body);
}
/** Every sentence the window can be given, from what was said and answered. */
const expectPlainWords = (text: string) => {
  expect(text).not.toMatch(/[/\\]|E[A-Z]{4,}|https?:|127\.0|\b[345]\d\d\b|sha|undefined/);
  expect(text).toMatch(/^[A-Z].*\.$/);
};

describe('a download', () => {
  it('puts the model in place, each file checked, and says so', async () => {
    const s = store();
    expect(s.list().map(m => [m.id, m.name, m.sizeBytes, m.attribution, m.state])).toEqual([
      ['one', 'Model One', TOTAL, 'its author', { kind: 'absent' }], ['two', 'Model Two', 5000, 'its author', { kind: 'absent' }],
    ]);
    expect(fs.existsSync(root), 'reading the list makes nothing').toBe(false);
    expect(await fetched(s)).toEqual({ kind: 'installed' });
    expectInstalled();
    expect(asked.map(a => a.file)).toEqual(['v.bin', 'a.bin', 'b.bin', 'c.bin']);
    expect(said[0]).toEqual({ id: 'one', state: { kind: 'downloading', received: 0, total: TOTAL } });
    expect(said.at(-1)).toEqual({ id: 'one', state: { kind: 'installed' } });
  });

  it('D1. does not start without the room, and the list says it first', () => {
    const needed = TOTAL + 1000;
    const s = store({ freeBytes: () => KEEP_FREE_BYTES + needed - 1 });
    expect(s.list()[0].disk).toEqual({ needed, kept: KEEP_FREE_BYTES, free: KEEP_FREE_BYTES + needed - 1, enough: false });
    const answer = s.download('one');
    expect(answer).toMatchObject({ ok: false, reason: expect.stringMatching(/Model One needs .* keeps .* free/) });
    expect(asked).toEqual([]);
    expect(stateOf(s)).toEqual({ kind: 'absent' });
    expect(store({ freeBytes: () => KEEP_FREE_BYTES + needed }).list()[0].disk.enough).toBe(true);
    expect(store({ freeBytes: () => null }).list()[0].disk, 'a disk that cannot be read refuses nothing').toMatchObject({ free: null, enough: true });
  });

  it('D1. counts what is already there', () => {
    plant('one.partial', { 'a.bin': BODY['a.bin'] });
    expect(store().list()[0].disk.needed).toBe(TOTAL + 1000 - BODY['a.bin'].length);
  });

  it('D2, D7. goes on where a drop, or a body that ended early, left it', async () => {
    tricks = { 'a.bin': [{ dropAt: 70_000 }], 'b.bin': [{ cutAt: 100_000 }] };
    const s = store();
    expect(await fetched(s)).toEqual({ kind: 'installed' });
    expectInstalled();
    expect(requests('a.bin')[1]).toMatchObject({ status: 206, range: expect.stringMatching(/^bytes=[1-9]\d*-$/) });
    expect(requests('b.bin')[1].range).toBe('bytes=100000-');
    expect(waits).toEqual([1000, 1000]);
  });

  it('D2. reads a partial file again: one changed meanwhile is not taken', async () => {
    const changed = Buffer.from(BODY['a.bin'].subarray(0, 50_000));
    changed[10] ^= 1;
    plant('one.partial', { 'a.bin.part': changed });
    const s = store();
    expect(await fetched(s)).toMatchObject({ kind: 'failed', reason: expect.stringMatching(/damaged/) });
    expect(requests('a.bin')[0].range).toBe('bytes=50000-');
    expect(names(at('one'))).toBeNull();
    expect(names(at('one.partial'))).toBeNull();
  });

  it('D2. hashes a whole file left there again too', async () => {
    const changed = Buffer.from(BODY['a.bin']);
    changed[10] ^= 1;
    plant('one.partial', { 'a.bin': changed, 'b.bin': BODY['b.bin'] });
    expect(await fetched(store())).toEqual({ kind: 'installed' });
    expectInstalled();
    expect(requests('a.bin')).toHaveLength(1);
    expect(requests('b.bin')).toHaveLength(0);
  });

  it.each([
    ['D3. the whole file to a range', { ignoreRange: true as const }, 1],
    ['D4. a range refused', { status: 416 }, 2],
    ['D5. a piece that starts elsewhere', { badRange: true as const }, 2],
  ])('%s starts the file over', async (_what, trick, times) => {
    plant('one.partial', { 'a.bin.part': BODY['a.bin'].subarray(0, 50_000) });
    tricks = { 'a.bin': [trick] };
    expect(await fetched(store())).toEqual({ kind: 'installed' });
    expectInstalled();
    expect(requests('a.bin')).toHaveLength(times);
    expect(requests('a.bin').at(-1)!.range).toBe(times === 1 ? 'bytes=50000-' : null);
  });

  it('D4. a partial file as long as the file is checked and not asked for; a longer one is dropped', async () => {
    plant('one.partial', { 'a.bin.part': BODY['a.bin'], 'b.bin.part': Buffer.concat([BODY['b.bin'], Buffer.from('x')]), 'c.bin.part': Buffer.alloc(1500) });
    expect(await fetched(store())).toEqual({ kind: 'installed' });
    expectInstalled();
    expect(asked.map(a => [a.file, a.range])).toEqual([['v.bin', null], ['b.bin', null], ['c.bin', null]]);
  });

  it.each([
    ['D6. a longer body', { body: Buffer.concat([BODY['b.bin'], Buffer.alloc(200_000)]) }],
    ['D10. another file of the same size', { body: bytes(7, 300_000) }],
  ])('%s is refused and not kept', async (_what, trick) => {
    tricks = { 'b.bin': [trick] };
    const s = store();
    expect(await fetched(s)).toMatchObject({ kind: 'failed', reason: expect.stringMatching(/Model One came out damaged/) });
    expect(requests('b.bin'), 'and not asked again').toHaveLength(1);
    expect(names(at('one'))).toBeNull();
    expect(names(at('one.partial')), 'the file already checked stays').toEqual(['a.bin']);
    expect(await fetched(s)).toEqual({ kind: 'installed' });
    expect(requests('a.bin')).toHaveLength(1);
  });

  it.each([403, 404, 410])('D9. %i is not asked again', async (status) => {
    tricks = { 'a.bin': [{ status }] };
    expect(await fetched(store())).toMatchObject({ kind: 'failed', reason: expect.stringMatching(/host refused/) });
    expect(requests('a.bin')).toHaveLength(1);
    expect(waits).toEqual([]);
  });

  it.each([429, 500, 503])('D9. %i is asked three times more, then the download waits for a click', async (status) => {
    tricks = { 'b.bin': Array.from({ length: 4 }, () => ({ status })) };
    const s = store();
    expect(await fetched(s)).toEqual({ kind: 'paused', received: BODY['a.bin'].length, total: TOTAL });
    expect(requests('b.bin')).toHaveLength(4);
    expect(waits).toEqual([1000, 4000, 16000]);
    expect(said.at(-1)!.state.kind).toBe('paused');
    expect(await fetched(s)).toEqual({ kind: 'installed' });
  });

  it('D11. a full disk gives the file\'s space back and keeps the checked ones', async () => {
    let full = true;
    const write = async (h: fs.promises.FileHandle, chunk: Uint8Array, position: number) => {
      if (full && position > 0 && (await h.stat()).size > 60_000 && fs.existsSync(at('one.partial', 'a.bin'))) throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
      await h.write(chunk, 0, chunk.length, position);
    };
    const s = store({ io: { write } });
    expect(await fetched(s)).toMatchObject({ kind: 'failed', reason: expect.stringMatching(/disk filled up/) });
    expect(names(at('one.partial'))).toEqual(['a.bin']);
    full = false;
    expect(await fetched(s)).toEqual({ kind: 'installed' });
  });

  it('D13. is one at a time, and the refusal says so', async () => {
    tricks = { 'a.bin': [{ hang: true }] };
    const s = store();
    s.download('one');
    expect(s.download('two')).toEqual({ ok: false, reason: 'Model One is downloading. One model downloads at a time.' });
    expect(s.download('one')).toMatchObject({ ok: false });
    expect(s.repair('one')).toMatchObject({ ok: false });
    expect(stateOf(s, 'two')).toEqual({ kind: 'absent' });
    await s.cancel('one');
  });

  it('D14. survives a quit: paused, then taken up again', async () => {
    tricks = { 'b.bin': [{ hang: true }] };
    const before = store();
    before.download('one');
    await expect.poll(() => (fs.existsSync(at('one.partial', 'b.bin.part')) ? fs.statSync(at('one.partial', 'b.bin.part')).size : 0)).toBe(100);
    await before.stop();
    expect(before.download('one'), 'nothing starts once Tars quits').toMatchObject({ ok: false });
    const s = store();
    expect(stateOf(s)).toEqual({ kind: 'paused', received: BODY['a.bin'].length + 100, total: TOTAL });
    said = [];
    expect(await fetched(s)).toEqual({ kind: 'installed' });
    expect(said[0].state, 'D31. from where it was').toEqual({ kind: 'downloading', received: BODY['a.bin'].length + 100, total: TOTAL });
    expect(requests('b.bin')[1].range).toBe('bytes=100-');
    expect(requests('a.bin')).toHaveLength(1);
  });

  it('D34. goes on when an empty partial file cannot be removed', async () => {
    tricks = { 'a.bin': [{ status: 503 }] };
    let held = true;
    const unlink = (file: string) => {
      if (held && file.endsWith('a.bin.part')) {
        held = false;
        throw Object.assign(new Error('held'), { code: 'EPERM' });
      }
      fs.unlinkSync(file);
    };
    expect(await fetched(store({ io: { unlink } }))).toEqual({ kind: 'installed' });
    expect(held, 'the file was held once').toBe(false);
    expectInstalled();
  });

  it('D15. is refused on an installed model', async () => {
    const s = store();
    await fetched(s);
    const before = asked.length;
    expect(s.download('one')).toEqual({ ok: false, reason: 'Model One is already installed.' });
    expect(asked).toHaveLength(before);
  });

  it('D16. keeps what was fetched when the last step is refused, and does only that step next time', async () => {
    let held = true;
    const rename = (from: string, to: string) => {
      if (held && to === at('one')) throw Object.assign(new Error('held'), { code: 'EPERM' });
      fs.renameSync(from, to);
    };
    const s = store({ io: { rename } });
    expect(await fetched(s)).toMatchObject({ kind: 'failed', reason: expect.stringMatching(/couldn't put it in place/) });
    const before = asked.length;
    held = false;
    expect(await fetched(s)).toEqual({ kind: 'installed' });
    expect(asked).toHaveLength(before);
    expectInstalled();
  });

  it('D22. says how far it is at most 4 times a second, never down, up to the size of the list', async () => {
    let now = 0;
    tricks = { 'a.bin': [{ dropAt: 150_000 }, { ignoreRange: true }] };
    const s = store({ now: () => { now += 100; return now; }, say: (id, state) => { said.push({ id, state: { ...state, at: now } as never }); } });
    await fetched(s);
    const steps = said.map(x => x.state as unknown as { kind: string; received: number; total: number; at: number }).filter(x => x.kind === 'downloading');
    expect(steps.length).toBeGreaterThan(2);
    expect(steps.map(x => x.received)).toEqual(steps.map(x => x.received).sort((a, b) => a - b));
    expect(steps.at(-1)).toMatchObject({ received: TOTAL, total: TOTAL });
    for (let i = 1; i < steps.length - 1; i++) expect(steps[i].at - steps[i - 1].at).toBeGreaterThanOrEqual(250);
  });

  it('D24. writes the folder down after the last step, not on Windows', async () => {
    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      const synced: string[] = [];
      const s = store({ root: path.join(dir, platform), platform, io: { syncFolder: d => { synced.push(d); } } });
      await fetched(s, 'two');
      expect(synced.includes(path.join(dir, platform)), platform).toBe(platform !== 'win32');
    }
  });

  it('D27. gives a silent server up, and asks again', async () => {
    tricks = { 'a.bin': [{ hang: true }] };
    expect(await fetched(store({ idleMs: 150 }))).toEqual({ kind: 'installed' });
    expect(requests('a.bin').map(a => a.range)).toEqual([null, 'bytes=100-']);
  });
});

describe('what the host says before the file (D8, D23)', () => {
  const URL = 'https://huggingface.co/a/b/resolve/x/d.bin';
  const good = () => sha(BODY['d.bin']);
  /** A model of one file on the web, whose host sends these redirects, each with its headers, then the file. */
  async function through(hops: { to: string; headers?: Record<string, string> }[]): Promise<{ state: DictationModelState; body: boolean }> {
    let body = false;
    const download = async (url: string, ask: DownloadAsk): Promise<Download> => {
      if (url !== URL) return overHttp(url, ask);
      for (const hop of hops) ask.follow(hop.to, hop.headers ?? {});
      body = true;
      return { status: 200, headers: {}, body: (async function* () { yield BODY['d.bin']; })() };
    };
    const list = catalog();
    list[2] = { ...list[2], files: [{ ...list[2].files[0], url: URL }] };
    const s = store({ download, catalog: list });
    const state = await fetched(s, 'two');
    return { state, body };
  }
  const cdn = (n: number) => Array.from({ length: n }, (_, i) => ({ to: `https://cdn${i}.example.com/x?sig=1` }));

  it('D8. follows five redirects to other https hosts, not six', async () => {
    expect(await through(cdn(5))).toEqual({ state: { kind: 'installed' }, body: true });
    await stores.at(-1)!.remove('two');
    expect(await through(cdn(6))).toMatchObject({ state: { kind: 'failed' }, body: false });
  });

  it.each(['http://cdn.example.com/x', 'http://127.0.0.1:80/x', 'ftp://cdn.example.com/x', 'file:///etc/passwd', 'nonsense'])('D8. does not follow %s', async (to) => {
    const { state, body } = await through([{ to }]);
    expect(body).toBe(false);
    expect(state).toMatchObject({ kind: 'failed' });
    expectPlainWords((state as { reason: string }).reason);
  });

  it('D23. refuses a host that names another file, and reads its mark as it comes', async () => {
    const mark = (etag: string) => [{ to: 'https://cdn.example.com/x', headers: { 'x-linked-etag': etag } }];
    expect(await through(mark(`"${'0'.repeat(64)}"`))).toMatchObject({ state: { kind: 'failed' }, body: false });
    for (const etag of [`"${good()}"`, good(), `W/"${good()}"`, `"${'0'.repeat(40)}"`]) {
      expect(await through(mark(etag)), etag).toEqual({ state: { kind: 'installed' }, body: true });
      await stores.at(-1)!.remove('two');
    }
  });
});

describe('Cancel, Remove and Repair', () => {
  it('D12. Cancel stops the request and leaves nothing', async () => {
    tricks = { 'b.bin': [{ hang: true }] };
    const s = store();
    s.download('one');
    await expect.poll(() => requests('b.bin').length).toBe(1);
    expect(await s.cancel('one')).toEqual({ ok: true });
    expect(stateOf(s)).toEqual({ kind: 'absent' });
    expect(said.at(-1)).toEqual({ id: 'one', state: { kind: 'absent' } });
    expect(names(root), 'the voice detector goes with it').toEqual([]);
    const count = said.length;
    await new Promise(done => setTimeout(done, 100));
    expect(said, 'and nothing is said after').toHaveLength(count);
    expect(await s.cancel('one'), 'nothing left to stop').toEqual({ ok: false });
    expect(await fetched(s)).toEqual({ kind: 'installed' });
  });

  it('D12. Cancel during the wait before another try stops it', async () => {
    tricks = { 'a.bin': [{ status: 503 }] };
    const s = store({ wait: (_ms, signal) => new Promise((_done, reject) => { signal.addEventListener('abort', () => reject(new Error('stopped'))); }) });
    s.download('one');
    await expect.poll(() => requests('a.bin').length).toBe(1);
    expect(await s.cancel('one')).toEqual({ ok: true });
    expect(requests('a.bin')).toHaveLength(1);
  });

  it('D33. Cancel just before that wait stops it too', async () => {
    tricks = { 'a.bin': [{ status: 503 }] };
    let cancelled: Promise<{ ok: boolean }> | undefined;
    let waited = 0;
    // The empty partial file goes just before the wait.
    const unlink = (file: string) => {
      if (file.endsWith('a.bin.part')) cancelled ??= s.cancel('one');
      if (fs.existsSync(file)) fs.unlinkSync(file);
    };
    const s = store({ io: { unlink }, wait: async () => { waited += 1; } });
    s.download('one');
    await expect.poll(() => cancelled !== undefined).toBe(true);
    expect(await cancelled).toEqual({ ok: true });
    expect(waited).toBe(0);
    expect(requests('a.bin')).toHaveLength(1);
  });

  it('D12. Cancel gives up a paused download', async () => {
    plant('one.partial', { 'a.bin.part': 'xx' });
    const s = store();
    expect(stateOf(s).kind).toBe('paused');
    expect(await s.cancel('one')).toEqual({ ok: true });
    expect(names(at('one.partial'))).toBeNull();
  });

  it('D18. Remove takes the model\'s files and no other', async () => {
    const s = store();
    await fetched(s);
    fs.writeFileSync(at('one', 'notes.txt'), 'mine');
    expect(await s.remove('one')).toEqual({ ok: true });
    expect(names(at('one'))).toEqual(['notes.txt']);
    expect(stateOf(s)).toEqual({ kind: 'absent' });
    expect(await fetched(s), 'and a download after that keeps it').toEqual({ kind: 'installed' });
    expect(names(at('one'))).toEqual(['a.bin', 'b.bin', 'c.bin', 'manifest.json', 'notes.txt']);
    expect(names(at('one.partial'))).toBeNull();
    fs.rmSync(at('one', 'notes.txt'));
    await s.remove('one');
    expect(names(root)).toEqual([]);
  });

  it('D19. Remove during a download stops it', async () => {
    tricks = { 'a.bin': [{ hang: true }] };
    const s = store();
    s.download('one');
    await expect.poll(() => requests('a.bin').length).toBe(1);
    expect(await s.remove('one')).toEqual({ ok: true });
    expect(names(root)).toEqual([]);
    expect(stateOf(s)).toEqual({ kind: 'absent' });
  });

  it('D20. the record decides nothing', async () => {
    const s = store();
    await fetched(s);
    for (const record of ['not json', JSON.stringify({ id: 'two', installedAt: 0 })]) {
      fs.writeFileSync(at('one', 'manifest.json'), record);
      expect(stateOf(store())).toEqual({ kind: 'installed' });
    }
    fs.rmSync(at('one', 'manifest.json'));
    expect(stateOf(store())).toEqual({ kind: 'installed' });
    plant('two', { 'manifest.json': JSON.stringify({ id: 'two', revision: 'r' }) });
    expect(stateOf(store(), 'two')).toEqual({ kind: 'absent' });
  });

  it('D21. a missing file or another size is damaged, and Repair fetches that one alone', async () => {
    const s = store();
    await fetched(s);
    fs.truncateSync(at('one', 'b.bin'), 10);
    const again = store();
    const state = stateOf(again);
    expect(state).toMatchObject({ kind: 'damaged' });
    expectPlainWords((state as { why: string }).why);
    expect(again.download('one')).toMatchObject({ ok: false, reason: expect.stringMatching(/Repair/) });
    asked = [];
    expect(again.repair('one')).toEqual({ ok: true });
    await again.settled();
    expect(stateOf(again)).toEqual({ kind: 'installed' });
    expect(asked.map(a => a.file)).toEqual(['b.bin']);
    expectInstalled();
  });

  it('D21. Repair finds a file of the right size with other bytes', async () => {
    const s = store();
    await fetched(s);
    const changed = Buffer.from(BODY['c.bin']);
    changed[0] ^= 1;
    fs.writeFileSync(at('one', 'c.bin'), changed);
    asked = [];
    said = [];
    s.repair('one');
    await s.settled();
    expect(asked.map(a => a.file)).toEqual(['c.bin']);
    expect(said[0].state).toEqual({ kind: 'verifying' });
    expectInstalled();
  });

  it('D32. a repair cancelled before it found anything changes nothing of what is known', async () => {
    const s = store();
    await fetched(s);
    s.repair('one');
    await s.cancel('one');
    expect(stateOf(s)).toEqual({ kind: 'installed' });
    expect(said.at(-1)!.state).toEqual({ kind: 'installed' });

    // Known to be wrong, by its bytes alone: a repair found it, and the host refused.
    const changed = Buffer.from(BODY['c.bin']);
    changed[0] ^= 1;
    fs.writeFileSync(at('one', 'c.bin'), changed);
    tricks = { 'c.bin': [{ status: 404 }] };
    s.repair('one');
    await s.settled();
    const known = stateOf(s);
    expect(known.kind).toBe('damaged');
    s.repair('one');
    await s.cancel('one');
    expect(stateOf(s)).toEqual(known);
  });

  it('D32. a repair cancelled once it found a changed file leaves the model damaged', async () => {
    const s = store();
    await fetched(s);
    const changed = Buffer.from(BODY['a.bin']);
    changed[0] ^= 1;
    fs.writeFileSync(at('one', 'a.bin'), changed);
    // Cancelled as it starts on the next file.
    let cancelled: Promise<{ ok: boolean }> | undefined;
    const lstat = fs.promises.lstat.bind(fs.promises);
    const spy = vi.spyOn(fs.promises, 'lstat').mockImplementation(((file: string) => {
      if (file === at('one', 'b.bin')) cancelled ??= s.cancel('one');
      return lstat(file);
    }) as never);
    try {
      s.repair('one');
      await s.settled();
      expect(await cancelled).toEqual({ ok: true });
    } finally { spy.mockRestore(); }
    expect(stateOf(s)).toEqual({ kind: 'damaged', why: 'The repair of Model One was interrupted. Repair it again.' });
  });

  it('D30. a repair that fails is a damaged model still, with its good files', async () => {
    const s = store();
    await fetched(s);
    fs.rmSync(at('one', 'c.bin'));
    tricks = { 'c.bin': [{ status: 404 }] };
    s.repair('one');
    await s.settled();
    expect(stateOf(s)).toMatchObject({ kind: 'damaged', why: expect.stringMatching(/host refused/) });
    expect(said.at(-1)!.state.kind).toBe('damaged');
    expect(names(at('one'))).toEqual(['a.bin', 'b.bin', 'manifest.json']);
    expect(await s.cancel('one')).toEqual({ ok: false });
    s.repair('one');
    await s.settled();
    expectInstalled();
  });

  it('D28. the voice detector comes with the first model and goes with the last', async () => {
    const s = store();
    await fetched(s);
    await fetched(s, 'two');
    expect(requests('v.bin')).toHaveLength(1);
    await s.remove('one');
    expect(stateOf(s, 'two')).toEqual({ kind: 'installed' });
    fs.rmSync(at('vad'), { recursive: true });
    expect(stateOf(s, 'two')).toMatchObject({ kind: 'damaged' });
    s.repair('two');
    await s.settled();
    expect(stateOf(s, 'two')).toEqual({ kind: 'installed' });
    await s.remove('two');
    expect(names(root)).toEqual([]);
  });

  it('D29. Remove says it when a file stays', async () => {
    const s = store({ io: { unlink: (p) => { if (p.endsWith('b.bin')) throw Object.assign(new Error('held'), { code: 'EBUSY' }); fs.unlinkSync(p); } } });
    await fetched(s);
    const answer = await s.remove('one');
    expect(answer).toMatchObject({ ok: false, reason: expect.stringMatching(/Model One/) });
    expectPlainWords((answer as { reason: string }).reason);
    expect(stateOf(s)).toMatchObject({ kind: 'damaged' });
  });
});

describe('where it writes', () => {
  let elsewhere: string;
  const link = (target: string, name: string, type: 'dir' | 'file' = 'dir') => {
    fs.mkdirSync(path.dirname(name), { recursive: true });
    fs.symlinkSync(target, name, type);
  };
  beforeEach(() => {
    elsewhere = path.join(dir, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.writeFileSync(path.join(elsewhere, 'keep'), 'mine');
  });
  const untouched = () => {
    expect(fs.readdirSync(elsewhere)).toEqual(['keep']);
    expect(fs.readFileSync(path.join(elsewhere, 'keep'), 'utf8')).toBe('mine');
  };

  const withLinks = canSymlink() ? it : it.skip;
  const why = canSymlink() ? '' : ` (${SYMLINK_SKIP_REASON})`;

  withLinks.each([['the models folder', () => root], ['the model\'s', () => at('one')], ['its partial one', () => at('one.partial')]])(`D17. not through a link at %s${why}`, async (_what, name) => {
    link(elsewhere, name());
    const s = store();
    const answer = s.download('one');
    await s.settled();
    const reason = answer.ok ? (stateOf(s) as { reason?: string }).reason! : answer.reason;
    expect(reason).toMatch(/plain folder/);
    await s.cancel('one');
    await s.remove('one');
    untouched();
    expect(fs.lstatSync(name()).isSymbolicLink()).toBe(true);
  });

  withLinks(`D17. not through a link at a file's name${why}`, async () => {
    link(path.join(elsewhere, 'keep'), at('one.partial', 'a.bin.part'), 'file');
    await fetched(store());
    untouched();
  });

  it('D17. not through a file\'s second name', async () => {
    fs.mkdirSync(at('one.partial'), { recursive: true });
    fs.linkSync(path.join(elsewhere, 'keep'), at('one.partial', 'a.bin.part'));
    expect(await fetched(store()), 'put aside, and the file fetched').toEqual({ kind: 'installed' });
    untouched();
  });

  // Windows moves no folder that holds an open file, so nothing can change it there.
  it.skipIf(process.platform === 'win32')('D17. not through a folder changed for a link between two files', async () => {
    tricks = { 'a.bin': [{ before: () => {
      fs.renameSync(at('one.partial'), at('moved'));
      link(elsewhere, at('one.partial'));
    } }] };
    expect((await fetched(store())).kind).toBe('failed');
    untouched();
    expect(names(at('one'))).toBeNull();
  });

  it('D25. never where agents are handed', () => {
    const handed = path.join(dir, 'handed');
    expect(() => store({ root: path.join(handed, 'dictation-models'), notUnder: handed })).toThrow();
    expect(() => store({ root: handed, notUnder: handed })).toThrow();
  });

  it('D26. acts on the catalog\'s models alone', async () => {
    const s = store();
    plant('../outside', { 'a.bin': 'mine' });
    for (const id of ['other', 'vad', '../outside', '', undefined, null, 3, {}, ['one'], '__proto__']) {
      for (const answer of [s.download(id), s.repair(id), await s.remove(id)]) {
        expect(answer, String(id)).toMatchObject({ ok: false });
        expectPlainWords((answer as { reason: string }).reason);
      }
      expect(await s.cancel(id)).toEqual({ ok: false });
    }
    expect(asked).toEqual([]);
    expect(fs.existsSync(path.join(root, '../outside/a.bin'))).toBe(true);
  });

  it('D26. says every failure in Tars\'s words', async () => {
    const reasons: string[] = [];
    const failures: [Trick, Partial<ModelsStoreDeps>][] = [
      [{ status: 404 }, {}], [{ body: bytes(7, 200_000) }, {}],
      [{}, { io: { write: async () => { throw Object.assign(new Error('ENOSPC: no space left, write /x/y'), { code: 'ENOSPC' }); } } }],
      [{}, { io: { write: async () => { throw Object.assign(new Error('EIO: i/o error, write /x/y'), { code: 'EIO' }); } } }],
      [{}, { io: { rename: () => { throw Object.assign(new Error('EPERM: /x/y'), { code: 'EPERM' }); } } }],
      [{}, { download: () => { throw new TypeError('no such thing'); } }],
    ];
    for (const [trick, over] of failures) {
      tricks = { 'a.bin': [trick] };
      const s = store(over);
      s.download('one');
      await s.settled();
      const state = stateOf(s);
      if (state.kind === 'failed') reasons.push(state.reason);
      await s.cancel('one');
    }
    expect(reasons).toHaveLength(6);
    for (const reason of reasons) expectPlainWords(reason);
  });
});
