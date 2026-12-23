import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CATALOG, MODELS, SILERO_VAD, catalogProblem, readCatalog, type CatalogEntry } from '../../../../electron/services/dictation/catalog';

/**
 * The dictation catalog (electron/services/dictation/catalog.ts): the models Tars offers, compiled in, each file at an
 * address that names an unchanging revision, with its size and sha256. What the models store fetches comes from here and
 * from nowhere else. A bad entry is not a bad download: it is a path Tars writes to, a host it asks, or a hash it trusts.
 * So the whole catalog is checked when it is read, and one bad entry refuses it all.
 *
 * How it fails, written before the code:
 * C1. An id that is not a plain folder name: `/`, `\`, `..`, NUL, uppercase, a space, a trailing dot, a name Windows
 *     keeps for a device, or one ending `.partial`, the store's own suffix. The id is a folder.
 * C2. A file name that is not a plain base name, for the same reasons, or one the store keeps for itself: `.part`,
 *     `manifest.json`.
 * C3. An address that is not https, on a host other than huggingface.co or github.com, with a user, a port, a query or a
 *     fragment, or spelled so that it reads as another; a Hugging Face one with no 40-hex commit (a branch moves); a
 *     GitHub one that is not a release file of k2-fsa/sherpa-onnx.
 * C4. A sha256 that is not 64 lowercase hex characters. Uppercase is refused, never lowered.
 * C5. A size that is not a positive safe integer; a total other than the sum of the files.
 * C6. Two entries with one id; two files of one entry with one name, whatever the case (macOS and Windows).
 * C7. An engine Tars does not know. `e2e-echo` outside a test's catalog.
 * C8. A test's catalog (DOROTHY_DICTATION_CATALOG) read without DOROTHY_E2E, or in a packaged build even with it. When it
 *     is read: not checked, able to name an address outside this computer, or able to change an entry of Tars's own.
 * C9. A model with no voice detector, or naming one the catalog does not hold.
 * C10. A model with no language, or a malformed code.
 * C11. Roles that do not fit the engine: one missing, or twice.
 * C12. The compiled-in catalog does not pass its own check, or no longer holds what was compared with the bytes served
 *      on 2026-12-07.
 */

type Change = (entry: CatalogEntry) => CatalogEntry;
const [PARAKEET] = MODELS;
const withParakeet = (change: Change) => [SILERO_VAD, change(PARAKEET)];
const file0 = (over: object): Change => e => ({ ...e, files: [{ ...e.files[0], ...over }, ...e.files.slice(1)] });
const HF = 'https://huggingface.co/a/b/resolve/ed5d745623472f97cfc2e6c2916ee248798fc5a8/encoder.int8.onnx';

describe('the dictation catalog', () => {
  it('C12. passes its own check, with three models and their voice detector', () => {
    expect(catalogProblem(CATALOG)).toBeNull();
    expect(CATALOG.map(e => [e.id, e.totalBytes, e.languages.length, e.license])).toEqual([
      ['silero-vad', 643_854, 0, 'MIT'],
      ['parakeet-tdt-0.6b-v3-int8', 670_576_784, 25, 'CC-BY-4.0'],
      ['whisper-large-v3-turbo-int8', 1_036_613_791, 100, 'MIT'],
      ['whisper-base-int8', 160_609_290, 99, 'MIT'],
    ]);
    for (const model of MODELS) expect(model.attribution, model.id).not.toBe('');
  });

  it.each(['../x', 'a/b', 'a\\b', '..', '.', '', 'a\0b', 'Parakeet', 'a b', 'a.', 'nul', 'com1.x', 'x.partial'])('C1. refuses the id %j', (id) => {
    expect(catalogProblem(withParakeet(e => ({ ...e, id })))).toMatch(/id/);
  });

  it.each(['../x', 'a/b', 'a\\b', '..', '.', '', '/etc/x', 'C:x', 'a\0b', 'a b', 'a.', 'NUL', 'com1.onnx', 'x.part', 'manifest.json', 'Manifest.JSON'])('C2. refuses the file name %j', (name) => {
    expect(catalogProblem(withParakeet(file0({ name })))).toMatch(/file name/);
  });

  it('C3. takes a pinned Hugging Face file', () => {
    expect(catalogProblem(withParakeet(file0({ url: HF })))).toBeNull();
  });

  it.each([
    HF.replace('https', 'http'),
    HF.replace('huggingface.co', 'huggingface.co.example.com'),
    HF.replace('huggingface.co', 'cdn.huggingface.co'),
    HF.replace('huggingface.co', 'user@huggingface.co'),
    HF.replace('huggingface.co', 'huggingface.co:8443'),
    HF.replace('huggingface.co', 'HuggingFace.co'),
    `${HF}?download=true`,
    `${HF}#x`,
    HF.replace(/resolve\/[0-9a-f]+/, 'resolve/main'),
    HF.replace('/a/b/', '/a/../b/'),
    'https://github.com/other/sherpa-onnx/releases/download/asr-models/x.onnx',
    'https://github.com/k2-fsa/sherpa-onnx/raw/master/x.onnx',
    'http://127.0.0.1:4000/x.onnx',
    'file:///etc/passwd',
    'not an address',
  ])('C3. refuses the address %s', (url) => {
    expect(catalogProblem(withParakeet(file0({ url })))).toMatch(/address/);
  });

  it.each(['', 'abc', PARAKEET.files[0].sha256.toUpperCase(), `${PARAKEET.files[0].sha256}0`, 'g'.repeat(64)])('C4. refuses the sha256 %j', (sha256) => {
    expect(catalogProblem(withParakeet(file0({ sha256 })))).toMatch(/sha256/);
  });

  it.each([0, -1, 1.5, Number.NaN, 2 ** 53, '12'])('C5. refuses the size %s', (size) => {
    expect(catalogProblem(withParakeet(file0({ size })))).toMatch(/size/);
  });

  it('C5. refuses a total other than the sum', () => {
    expect(catalogProblem(withParakeet(e => ({ ...e, totalBytes: e.totalBytes + 1 })))).toMatch(/total/);
  });

  it('C6. refuses one id twice, and one file name twice', () => {
    expect(catalogProblem([...CATALOG, PARAKEET])).toMatch(/twice/);
    expect(catalogProblem(withParakeet(e => ({ ...e, files: e.files.map((f, i) => (i === 1 ? { ...f, name: e.files[0].name.toUpperCase() } : f)) })))).toMatch(/twice/);
  });

  it('C7. refuses an engine it does not know, and the tests\' own', () => {
    for (const engine of ['other', 'e2e-echo', undefined]) expect(catalogProblem(withParakeet(e => ({ ...e, engine: engine as never }))), String(engine)).toMatch(/engine/);
  });

  it('C9. refuses a model without a voice detector the catalog holds', () => {
    expect(catalogProblem(withParakeet(({ vad: _vad, ...e }) => e))).toMatch(/voice detector/);
    expect(catalogProblem(withParakeet(e => ({ ...e, vad: 'other' })))).toMatch(/voice detector/);
    expect(catalogProblem(withParakeet(e => ({ ...e, vad: e.id }))), 'a model is none').toMatch(/voice detector/);
    expect(catalogProblem([PARAKEET])).toMatch(/voice detector/);
  });

  it('C10. refuses no language, and a malformed code', () => {
    for (const languages of [[], ['EN'], ['english'], [''], ['en', 'f']]) expect(catalogProblem(withParakeet(e => ({ ...e, languages }))), languages.join()).toMatch(/language/);
  });

  it('C11. refuses a role missing or twice', () => {
    const roles = (change: (files: CatalogEntry['files']) => CatalogEntry['files']) => withParakeet((e) => {
      const files = change(e.files);
      return { ...e, files, totalBytes: files.reduce((n, f) => n + f.size, 0) };
    });
    expect(catalogProblem(roles(f => f.filter(x => x.role !== 'joiner')))).toMatch(/roles/);
    expect(catalogProblem(roles(f => f.map(x => (x.role === 'joiner' ? { ...x, role: 'decoder' as const } : x))))).toMatch(/roles/);
    expect(catalogProblem(roles(() => []))).toMatch(/roles/);
  });

  describe('C8. a test\'s own catalog', () => {
    let dir: string;
    let file: string;
    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-dictation-catalog-'));
      file = path.join(dir, 'catalog.json');
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    const at = (name: string, url = `http://127.0.0.1:4000/${name}`) => ({ name, url, size: 3, sha256: 'a'.repeat(64) });
    const vad = { id: 'e2e-vad', name: 'V', engine: 'vad', revision: 'r', languages: [], license: 'MIT', attribution: 'x', totalBytes: 3, files: [{ ...at('v.bin'), role: 'vad' }] };
    const echo = {
      id: 'e2e-echo', name: 'Echo', engine: 'e2e-echo', revision: 'r', languages: ['en'], license: 'MIT', attribution: 'x', vad: 'e2e-vad', totalBytes: 9,
      files: [{ ...at('a.bin'), role: 'encoder' }, { ...at('b.bin'), role: 'decoder' }, { ...at('c.bin'), role: 'tokens' }],
    };
    const given = (entries: unknown) => fs.writeFileSync(file, JSON.stringify(entries));
    const ids = (env: Record<string, string>, packaged = false) => readCatalog(env, packaged).map(e => e.id);

    it('is read for a test alone, beside Tars\'s own', () => {
      given([vad, echo]);
      const own = CATALOG.map(e => e.id);
      expect(ids({ DOROTHY_DICTATION_CATALOG: file })).toEqual(own);
      expect(ids({ DOROTHY_E2E: '1', DOROTHY_DICTATION_CATALOG: file }, true)).toEqual(own);
      expect(ids({ DOROTHY_E2E: '1' })).toEqual(own);
      expect(ids({ DOROTHY_E2E: '1', DOROTHY_DICTATION_CATALOG: file })).toEqual([...own, 'e2e-vad', 'e2e-echo']);
    });

    it('is checked, names this computer alone, and changes nothing of Tars\'s own', () => {
      const read = () => readCatalog({ DOROTHY_E2E: '1', DOROTHY_DICTATION_CATALOG: file }, false);
      given([{ ...vad, id: '../x' }]);
      expect(read).toThrow(/id/);
      for (const url of ['https://example.com/v.bin', 'http://localhost:4000/v.bin', 'http://127.0.0.1/v.bin', 'http://127.0.0.1:4000/v.bin?x', PARAKEET.files[0].url]) {
        given([{ ...vad, files: [{ ...at('v.bin', url), role: 'vad' }] }]);
        expect(read, url).toThrow(/address/);
      }
      given([{ ...vad, id: 'silero-vad' }]);
      expect(read).toThrow(/twice/);
      given({ not: 'a list' });
      expect(read).toThrow(/list/);
    });
  });
});
