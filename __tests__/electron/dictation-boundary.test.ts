import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Answer, Caller, EngineHost } from '../../electron/host/engine-host';
import { TestHost } from '../setup/test-host';

/**
 * What Tars fetches from the web for dictation, it fetches at the owner's click in its window, and at no other time.
 *
 * How it fails, written before the code:
 *  B1. An API route, or a tool of one of the MCP servers, reaches the models: an agent can have a gigabyte fetched.
 *  B2. Another part of the main process holds the models' store, so that a start, a timer, a message or a bot could.
 *  B3. A call that is not the main window's own page is taken: another window, a frame.
 *  B4. Registering the channels, or reading the list, fetches or writes something.
 *  B5. The models are put anywhere but in Tars's own data folder, or in the one agents are handed.
 *  B6. An address, a path or a sha256 reaches the window.
 *  B7. A quit does not wait for the download to let go of its files.
 */

const ROOT = path.resolve(__dirname, '../..');
const sources = (dir: string): { file: string; text: string }[] => {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.')) return [];
    if (entry.isDirectory()) return sources(full);
    return /\.(ts|mts|cjs|js|mjs)$/.test(entry.name) ? [{ file: path.relative(ROOT, full).split(path.sep).join('/'), text: fs.readFileSync(full, 'utf8') }] : [];
  });
};

describe('nothing but the window reaches the models', () => {
  it('B1: no API route and no MCP tool', () => {
    const routes = [...sources(path.join(ROOT, 'electron/services/api-routes')), ...sources(path.join(ROOT, 'electron/services')).filter(f => f.file.endsWith('/api-server.ts'))];
    const servers = fs.readdirSync(ROOT).filter(d => d.startsWith('mcp-')).flatMap(d => sources(path.join(ROOT, d, 'src')));
    expect(routes.length).toBeGreaterThan(5);
    expect(servers.length).toBeGreaterThan(5);
    for (const f of [...routes, ...servers]) expect(f.text, f.file).not.toMatch(/services\/dictation|dictation\/(models-store|catalog)|dictation:[a-z]|dictation-models|\/api\/dictation/);
  });

  it('B2: the window\'s handlers alone hold the store and answer the channels', () => {
    const main = sources(path.join(ROOT, 'electron'));
    expect(main.filter(f => /\bcreateModelsStore\b/.test(f.text)).map(f => f.file).sort()).toEqual(['electron/handlers/dictation-handlers.ts', 'electron/services/dictation/models-store.ts']);
    expect(main.filter(f => /['"]dictation:(catalog|download|repair|cancel|remove)['"]/.test(f.text)).map(f => f.file).sort()).toEqual(['electron/handlers/dictation-handlers.ts', 'electron/preload.ts']);
    expect(main.filter(f => /['"][./\w-]*dictation-handlers['"]/.test(f.text)).map(f => f.file)).toEqual(['electron/handlers/ipc-handlers.ts']);
  });
});

describe('the channels', () => {
  /** A host whose only window is OWNER, and whose network is a list of what was asked. */
  class Desk extends TestHost {
    asked: string[] = [];
    quits: (() => void | Promise<void>)[] = [];
    stopped = false;
    override fromOwner(caller: Caller): boolean { return (caller as unknown) === OWNER; }
    override onQuit(fn: () => void | Promise<void>): void { this.quits.push(fn); }
    override download: EngineHost['download'] = (url, { signal }) => {
      this.asked.push(url);
      return new Promise((_answer, reject) => { signal.addEventListener('abort', () => { this.stopped = true; reject(new Error('stopped')); }); });
    };
  }
  const OWNER = { window: 'main' };
  const PARAKEET = 'parakeet-tdt-0.6b-v3-int8';
  let dir: string;
  let desk: Desk;
  let said: unknown[];
  let unsubscribe: () => void;
  const ask = (channel: string, id?: string, caller: unknown = OWNER) => Promise.resolve((desk.answers.get(channel) as (...a: unknown[]) => ReturnType<Answer>)(caller, id));

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-dictation-boundary-'));
    fs.mkdirSync(path.join(dir, 'userData'));
    desk = new Desk(dir);
    vi.resetModules();
    (await import('../../electron/host/host')).setHost(desk);
    const { setFreeSpaceReader } = await import('../../electron/core/disk-space');
    setFreeSpaceReader(() => 1e12);
    said = [];
    const events = await import('../../electron/host/events');
    unsubscribe = events.subscribe((event) => { if (event.kind === 'event') said.push([event.channel, event.args, event.to]); });
    (await import('../../electron/handlers/dictation-handlers')).registerDictationHandlers();
  });
  afterEach(async () => {
    for (const quit of desk.quits) await quit();
    unsubscribe();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('B4, B6: the list fetches nothing, writes nothing, and shows no address', async () => {
    const list = await ask('dictation:catalog') as { id: string; disk: { enough: boolean } }[];
    expect(list.map(m => m.id)).toEqual([PARAKEET, 'whisper-large-v3-turbo-int8', 'whisper-base-int8']);
    expect(list.every(m => m.disk.enough)).toBe(true);
    for (const m of list) expect(Object.keys(m).sort()).toEqual(['attribution', 'disk', 'id', 'languages', 'license', 'name', 'sizeBytes', 'state']);
    expect(JSON.stringify(list)).not.toMatch(/https?:|[0-9a-f]{40}|\.onnx|userData/);
    expect(desk.asked).toEqual([]);
    expect(fs.readdirSync(path.join(dir, 'userData'))).toEqual([]);
  });

  it('B3: only the main window\'s page downloads, repairs, cancels or removes', async () => {
    for (const caller of [{ window: 'other' }, {}, undefined]) {
      for (const channel of ['download', 'repair', 'cancel', 'remove']) expect(await ask(`dictation:${channel}`, PARAKEET, caller), channel).toMatchObject({ ok: false });
    }
    expect(desk.asked).toEqual([]);
    expect(fs.readdirSync(path.join(dir, 'userData'))).toEqual([]);
  });

  it('B5, B7: the owner\'s click fetches into Tars\'s own folder, says so to the main window, and a quit stops it', async () => {
    expect(await ask('dictation:download', PARAKEET)).toEqual({ ok: true });
    await expect.poll(() => desk.asked).toEqual(['https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx']);
    expect(fs.readdirSync(path.join(dir, 'userData'))).toEqual(['dictation-models']);
    expect(said[0]).toEqual(['dictation:state', [{ id: PARAKEET, state: { kind: 'downloading', received: 0, total: 670_576_784 } }], 'main']);
    expect(desk.quits).toHaveLength(1);
    await desk.quits[0]();
    expect(desk.stopped).toBe(true);
    expect(await ask('dictation:download', PARAKEET)).toMatchObject({ ok: false });
  });
});
