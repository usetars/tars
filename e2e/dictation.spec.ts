// E2E: the engine of the dictation models (3.0.0, FRO-851), in the real app, over Chromium's own network, against a
// server of the test's own. No model is downloaded and nothing leaves this computer: the test adds two small models to
// Tars's catalog (DOROTHY_DICTATION_CATALOG), and asks for those alone. The page is e2e/dictation-settings.spec.ts's.
//
// How it can fail, written before the code:
// 1. Something is fetched, or a folder made, before a click asks for it.
// 2. A redirect is not followed, or one that leaves this server is.
// 3. A dropped connection starts the file over, or never comes back.
// 4. A quit in the middle leaves something that cannot be used, or the next start does not take it up again.
// 5. What is put in place is not what was served, or is put where agents are handed.
// 6. A damaged download is kept, or put in place.
// 7. Cancel leaves the request going, or files there.
// 8. A second download starts beside the first.
// 9. A changed file is not seen, or its repair fetches the others too.
// 10. Remove takes a file that is not Tars's, or leaves one of its own.
// 11. The window is not told of a state, or is told an address, a path or a code.
//
// Artefact: values.json (each state the window was told, each request the server received, the files' sha256).
// Red on 4ca83d461: the window has no `electronAPI.dictation`.
// Reproduce: npx playwright test e2e/dictation.spec.ts
import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { DictationAnswer, DictationModelState, DictationModelView } from '../src/types/electron';
import { launchSandboxed, listenForErrors, recordValues, removeHome, seedSandbox } from './fixture.mjs';
import { DEV_URL, apiPort } from './ports.mjs';

const MB = 1024 * 1024;
/** The same bytes at each run, and no two files alike. */
const bytes = (seed: number, size: number) => Buffer.concat(Array.from({ length: Math.ceil(size / 32) }, (_, i) => createHash('sha256').update(`${seed}:${i}`).digest())).subarray(0, size);
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const FILES: Record<string, Buffer> = {
  'vad.bin': bytes(1, 64 * 1024), 'encoder.bin': bytes(2, 3 * MB), 'decoder.bin': bytes(3, 2 * MB), 'tokens.txt': bytes(4, 4096),
  'other-encoder.bin': bytes(5, MB), 'other-decoder.bin': bytes(6, 1000), 'other-tokens.txt': bytes(7, 1000),
};
const ECHO = 'e2e-echo';
const OTHER = 'e2e-other';

/** What the server does with the next request for a file. */
type Trick = { redirect?: string; dropAt?: number; holdAt?: number; body?: Buffer };
interface Asked { file: string; range: string | null; status: number; closed?: true }

async function modelHost() {
  const asked: Asked[] = [];
  const tricks: Record<string, Trick[]> = {};
  const server = http.createServer((req, res) => {
    const file = (req.url ?? '').split('/').pop()!;
    const trick = tricks[file]?.shift() ?? {};
    const range = req.headers.range ?? null;
    const whole = trick.body ?? FILES[file];
    const from = range ? Number(/^bytes=(\d+)-$/.exec(range)?.[1]) : 0;
    const told: Asked = { file, range, status: trick.redirect ? 302 : range ? 206 : 200 };
    asked.push(told);
    res.on('close', () => { if (!res.writableFinished) told.closed = true; });
    if (trick.redirect) { res.writeHead(302, { location: trick.redirect }); res.end(); return; }
    res.writeHead(told.status, { 'content-length': whole.length - from, ...(range ? { 'content-range': `bytes ${from}-${whole.length - 1}/${whole.length}` } : {}) });
    const stopAt = trick.dropAt ?? trick.holdAt;
    if (stopAt === undefined) { res.end(whole.subarray(from)); return; }
    res.write(whole.subarray(from, stopAt), () => { if (trick.dropAt !== undefined) setTimeout(() => res.destroy(), 300); });
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as AddressInfo;
  return {
    asked, tricks, at: (file: string) => `http://127.0.0.1:${port}/${file}`,
    close: () => { server.closeAllConnections(); return new Promise(done => server.close(done)); },
  };
}

type Api = { electronAPI: { dictation: {
  catalog(): Promise<DictationModelView[]>; download(id: string): Promise<DictationAnswer>; repair(id: string): Promise<DictationAnswer>;
  remove(id: string): Promise<DictationAnswer>; cancel(id: string): Promise<{ ok: boolean }>; onState(cb: (said: unknown) => void): () => void;
} } };

test('dictation models: fetched at a click, taken up again, checked, repaired and removed', async () => {
  test.setTimeout(300_000);
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dorothy-e2e-dictation-')));
  seedSandbox(home);
  const web = await modelHost();
  const files = (list: [string, string][]) => list.map(([name, role]) => ({ name, role, url: web.at(name), size: FILES[name].length, sha256: sha(FILES[name]) }));
  const entry = (id: string, name: string, engine: string, list: [string, string][], over: object) => ({
    id, name, engine, revision: 'test', languages: ['en'], license: 'MIT', attribution: 'The test', files: files(list), totalBytes: files(list).reduce((n, f) => n + f.size, 0), ...over,
  });
  const catalog = path.join(home, 'dictation-catalog.json');
  fs.writeFileSync(catalog, JSON.stringify([
    entry('e2e-vad', 'Test detector', 'vad', [['vad.bin', 'vad']], { languages: [] }),
    entry(ECHO, 'Echo', 'e2e-echo', [['encoder.bin', 'encoder'], ['decoder.bin', 'decoder'], ['tokens.txt', 'tokens']], { vad: 'e2e-vad' }),
    entry(OTHER, 'Other', 'e2e-echo', [['other-encoder.bin', 'encoder'], ['other-decoder.bin', 'decoder'], ['other-tokens.txt', 'tokens']], { vad: 'e2e-vad' }),
  ]));
  const TOTAL = 5 * MB + 4096;

  const values: Record<string, unknown> = {};
  const keep = (name: string, value: unknown) => { values[name] = value; recordValues(values); };
  const errors: string[] = [];
  let app: ElectronApplication | undefined;
  let page!: Page;
  let userData = '';
  const start = async () => {
    app = await launchSandboxed(electron, home, { env: { NODE_ENV: 'development', DOROTHY_DEV_URL: DEV_URL, DOROTHY_API_PORT: apiPort(32066), DOROTHY_E2E: '1', DOROTHY_DICTATION_CATALOG: catalog } });
    page = await app.firstWindow();
    listenForErrors(page, errors);
    await page.waitForLoadState('domcontentloaded');
    userData = await app.evaluate(({ app: tars }) => tars.getPath('userData'));
    // Kept by the page: every state it is told.
    await page.evaluate(() => {
      const held = window as unknown as Api & { told: unknown[] };
      held.told = [];
      held.electronAPI.dictation.onState(said => held.told.push(said));
    });
  };
  const list = () => page.evaluate(() => (window as unknown as Api).electronAPI.dictation.catalog());
  const state = async (id = ECHO): Promise<DictationModelState> => (await list()).find(m => m.id === id)!.state;
  const ask = (what: 'download' | 'repair' | 'remove' | 'cancel', id = ECHO) =>
    page.evaluate(([name, model]) => (window as unknown as Api).electronAPI.dictation[name](model), [what, id] as const);
  const told = () => page.evaluate(() => (window as unknown as { told: { id: string; state: DictationModelState }[] }).told.splice(0));
  const becomes = (kind: DictationModelState['kind'], id = ECHO) => expect.poll(async () => (await state(id)).kind, { timeout: 60_000 }).toBe(kind);
  const models = (...p: string[]) => path.join(userData, 'dictation-models', ...p);
  const names = (dir: string) => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : null);
  const inPlace = () => Object.fromEntries(['encoder.bin', 'decoder.bin', 'tokens.txt'].map(f => [f, sha(fs.readFileSync(models(ECHO, f)))]));
  const right = Object.fromEntries(['encoder.bin', 'decoder.bin', 'tokens.txt'].map(f => [f, sha(FILES[f])]));

  try {
    // 1.
    await start();
    expect((await list()).map(m => [m.id, m.state.kind])).toEqual([
      ['parakeet-tdt-0.6b-v3-int8', 'absent'], ['whisper-large-v3-turbo-int8', 'absent'], ['whisper-base-int8', 'absent'], [ECHO, 'absent'], [OTHER, 'absent'],
    ]);
    expect(web.asked).toEqual([]);
    expect(names(models())).toBeNull();
    keep('the list', await list());

    // 2: one hop on this server, then the file. 3: dropped at 1 MB. 4: held in the second file, and Tars quits.
    web.tricks['encoder.bin'] = [{ redirect: web.at('moved/encoder.bin') }, { dropAt: MB }];
    web.tricks['decoder.bin'] = [{ holdAt: MB }];
    expect(await ask('download')).toEqual({ ok: true });
    await expect.poll(async () => { const s = await state(); return s.kind === 'downloading' ? s.received : s.kind; }, { timeout: 60_000 }).toBe(4 * MB);
    expect(web.asked.filter(a => a.file === 'encoder.bin').map(a => [a.status, a.range])).toEqual([[302, null], [200, null], [206, expect.stringMatching(/^bytes=[1-9]\d*-$/)]]);

    // 8.
    expect(await ask('download', OTHER)).toEqual({ ok: false, reason: 'Echo is downloading. One model downloads at a time.' });
    keep('while downloading', await told());
    await app!.close();
    expect(names(models(ECHO))).toBeNull();
    expect(names(models(`${ECHO}.partial`))).toEqual(['decoder.bin.part', 'encoder.bin']);

    await start();
    expect(await state()).toEqual({ kind: 'paused', received: 4 * MB, total: TOTAL });
    expect(web.asked.filter(a => a.file === 'decoder.bin'), 'a start of Tars asks for nothing').toHaveLength(1);
    expect(await ask('download')).toEqual({ ok: true });
    await becomes('installed');
    // 5.
    expect(inPlace()).toEqual(right);
    expect(web.asked.filter(a => a.file === 'decoder.bin').map(a => a.range)).toEqual([null, `bytes=${MB}-`]);
    expect(names(models())).toEqual([ECHO, 'e2e-vad']);
    expect(names(path.join(home, '.tars', 'dictation-models'))).toBeNull();
    keep('taken up again', { told: await told(), files: inPlace(), asked: [...web.asked] });

    // 9: the same size, one byte changed, and another file cut short.
    const changed = Buffer.from(FILES['tokens.txt']);
    changed[7] ^= 1;
    fs.writeFileSync(models(ECHO, 'tokens.txt'), changed);
    fs.truncateSync(models(ECHO, 'decoder.bin'), 10);
    await becomes('damaged');
    web.asked.length = 0;
    expect(await ask('repair')).toEqual({ ok: true });
    await becomes('installed');
    expect(web.asked.map(a => a.file)).toEqual(['decoder.bin', 'tokens.txt']);
    expect(inPlace()).toEqual(right);
    keep('repaired', { told: await told(), asked: [...web.asked] });

    // 6, and 2: a redirect out of this server. Nothing is asked there: the name is one that no network has.
    web.tricks['other-encoder.bin'] = [{ body: bytes(99, MB) }, { redirect: 'https://models.example.invalid/x' }];
    await ask('download', OTHER);
    await becomes('failed', OTHER);
    const damaged = await state(OTHER);
    expect(names(models(OTHER))).toBeNull();
    await ask('download', OTHER);
    await expect.poll(() => web.asked.filter(a => a.file === 'other-encoder.bin').length).toBe(2);
    await becomes('failed', OTHER);
    const elsewhere = await state(OTHER);
    expect(damaged).toEqual({ kind: 'failed', reason: 'The download of Other came out damaged and was removed. Try again.' });
    expect(elsewhere).toEqual({ kind: 'failed', reason: 'The host of Other refused the download. Tars can\'t fetch it now.' });

    // 7.
    web.tricks['other-encoder.bin'] = [{ holdAt: 1000 }];
    await ask('download', OTHER);
    await expect.poll(async () => { const s = await state(OTHER); return s.kind === 'downloading' ? s.received : s.kind; }).toBe(1000);
    expect(await ask('cancel', OTHER)).toEqual({ ok: true });
    await expect.poll(() => web.asked.at(-1)!.closed).toBe(true);
    expect(await state(OTHER)).toEqual({ kind: 'absent' });
    expect(names(models())).toEqual([ECHO, 'e2e-vad']);
    keep('refused and cancelled', { damaged, elsewhere, told: await told() });

    // 10.
    fs.writeFileSync(models(ECHO, 'notes.txt'), 'mine');
    expect(await ask('remove')).toEqual({ ok: true });
    expect(names(models())).toEqual([ECHO]);
    expect(names(models(ECHO))).toEqual(['notes.txt']);
    expect(await state()).toEqual({ kind: 'absent' });
    keep('removed', await told());

    // 11.
    expect(JSON.stringify(values['while downloading'])).toMatch(/"kind":"downloading"/);
    const { files: _files, asked: _asked, ...said } = { ...(values['taken up again'] as Record<string, unknown>) };
    expect(JSON.stringify([values['the list'], values['while downloading'], said, values['refused and cancelled'], values.removed])).not.toMatch(/https?:|127\.0\.0\.1|dictation-models|E[A-Z]{5,}|[0-9a-f]{40}/);
    expect(errors).toEqual([]);
  } finally {
    await app?.close().catch(() => {});
    await web.close();
    await removeHome(home);
  }
});
