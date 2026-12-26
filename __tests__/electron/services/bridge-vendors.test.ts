import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';

/**
 * Qwen, NVIDIA and Nous through Tars's bridge, each with its own key (2.1.3). Their addresses are fixed, so the
 * bridge's own fetch is sent to a stand-in on 127.0.0.1 that keeps the address it was meant for; nothing leaves the
 * machine, and any address that is not one of theirs fails the test.
 *
 * How it fails, written before the code (2026-12-26):
 * W1. A vendor is asked at another address than its documentation's, or not at all.
 * W2. A KEY GOES TO ANOTHER SERVICE than its own: one vendor's to another, or with every key set, the wrong one.
 * W3. A Qwen key made in China is refused by the international address (401) and Tars stops there; or every request
 *     then goes on asking the address that refuses it.
 * W4. The second address is asked for something else than a refused key: a full account, a wrong model, an answer.
 * W5. The answer Tars hands back, or its log, holds the key.
 * W6. A key taken away between two requests: the vendor is still asked, with no key or with the old one.
 * W7. An error on a block Tars cannot translate names Venice to a person who uses another service.
 */

const TOKEN = 'b'.repeat(64);
const BRIDGE_PORT = 31894;
const KEYS = { veniceApiKey: 'key-of-venice', qwenApiKey: 'key-of-qwen', nvidiaApiKey: 'key-of-nvidia', nousPortalApiKey: 'key-of-nous' };
const QWEN_WORLD = 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions';
const QWEN_CHINA = 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions';

const box = vi.hoisted(() => ({ settings: {} as Record<string, unknown> }));

vi.mock('../../../electron/constants', () => ({
  get BRIDGE_TOKEN_FILE() { return `${process.env.HOME}/.tars-private/bridge-token`; },
  API_PORT: BRIDGE_PORT - 1,
  OPENAI_BRIDGE_PORT: BRIDGE_PORT,
  DATA_DIR: '/tmp/tars-bridge-vendors-test',
  dataPath: (f: string) => `/tmp/tars-bridge-vendors-test/${f}`,
}));
vi.mock('../../../electron/providers/cli-provider', () => ({
  readAppSettingsFromDisk: () => box.settings,
  isValidOpenAIBaseUrl: () => true,
}));

let bridge: typeof import('../../../electron/services/openai-bridge');
let standIn: http.Server;
let standInUrl = '';
/** What each vendor was asked, by the address the bridge meant. */
let asked: { url: string; auth: string | undefined; model: unknown }[] = [];
/** The status an address answers with; 200 when it is not here. */
let refuses: Record<string, number> = {};
const realFetch = globalThis.fetch;

const ask = async (vendor: string, body: object = { model: 'm', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] }) => {
  const res = await realFetch(`http://127.0.0.1:${BRIDGE_PORT}/${vendor}/v1/messages`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(body),
  });
  return { status: res.status, text: await res.text() };
};

beforeAll(async () => {
  fs.mkdirSync(`${process.env.HOME}/.tars-private`, { recursive: true, mode: 0o700 });
  fs.writeFileSync(`${process.env.HOME}/.tars-private/bridge-token`, TOKEN, { mode: 0o600 });
  standIn = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c as Buffer));
    req.on('end', () => {
      const url = String(req.headers['x-meant-for']);
      asked.push({ url, auth: req.headers.authorization, model: JSON.parse(Buffer.concat(chunks).toString()).model });
      const status = refuses[url] ?? 200;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(status === 200
        ? { id: 'c1', choices: [{ message: { role: 'assistant', content: 'Hello' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }
        : { error: { code: status === 401 ? 'invalid_api_key' : 'refused', message: `refused ${status}` } }));
    });
  });
  await new Promise<void>(r => standIn.listen(0, '127.0.0.1', r));
  standInUrl = `http://127.0.0.1:${(standIn.address() as AddressInfo).port}/`;
  vi.stubGlobal('fetch', (url: string, init: RequestInit) =>
    realFetch(standInUrl, { ...init, headers: { ...(init.headers as Record<string, string>), 'x-meant-for': url } }));
  bridge = await import('../../../electron/services/openai-bridge');
  bridge.startOpenAIBridgeServer();
  await vi.waitFor(async () => { await realFetch(`http://127.0.0.1:${BRIDGE_PORT}/`); });
});

afterAll(async () => {
  bridge.stopOpenAIBridgeServer();
  vi.unstubAllGlobals();
  await new Promise<void>(r => standIn.close(() => r()));
});

beforeEach(() => {
  asked = [];
  refuses = {};
  box.settings = { ...KEYS };
});

describe('each vendor at its own address, with its own key', () => {
  it.each([
    ['nvidia', 'https://integrate.api.nvidia.com/v1/chat/completions', KEYS.nvidiaApiKey],
    ['nous', 'https://inference-api.nousresearch.com/v1/chat/completions', KEYS.nousPortalApiKey],
    ['qwen', QWEN_WORLD, KEYS.qwenApiKey],
    ['venice', 'https://api.venice.ai/api/v1/chat/completions', KEYS.veniceApiKey],
  ])('W1, W2. %s', async (vendor, url, key) => {
    const r = await ask(vendor);
    expect(r.status, r.text).toBe(200);
    expect(JSON.parse(r.text).content).toEqual([{ type: 'text', text: 'Hello' }]);
    expect(asked).toEqual([{ url, auth: `Bearer ${key}`, model: 'm' }]);
  });

  it.each([['qwen', 'qwenApiKey'], ['nvidia', 'nvidiaApiKey'], ['nous', 'nousPortalApiKey']])('W6. %s is not asked once its key is gone', async (vendor, field) => {
    box.settings = { ...KEYS, [field]: '' };
    const r = await ask(vendor);
    expect(r.status).toBe(401);
    expect(asked).toEqual([]);
  });

  it('W5. a refusal is handed back as the vendor wrote it, and holds no key', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    refuses = { 'https://integrate.api.nvidia.com/v1/chat/completions': 401 };
    const r = await ask('nvidia');
    expect(r.status).toBe(401);
    expect(r.text).toContain('refused 401');
    expect(asked).toHaveLength(1);
    expect(r.text + JSON.stringify(log.mock.calls)).not.toContain('key-of-');
    log.mockRestore();
  });

  it('W7. a block it cannot translate names no service', async () => {
    const r = await ask('nvidia', { model: 'm', messages: [{ role: 'user', content: [{ type: 'document' }] }] });
    expect(r.status).toBe(400);
    expect(r.text).toContain('document');
    expect(r.text).not.toContain('Venice');
    expect(asked).toEqual([]);
  });
});

describe("Qwen's two addresses", () => {
  it('W4. anything but a refused key is handed back from the first, and the second is not asked', async () => {
    for (const status of [400, 403, 404, 429, 500]) {
      asked = [];
      refuses = { [QWEN_WORLD]: status };
      expect((await ask('qwen')).status).toBe(status);
      expect(asked.map(a => a.url)).toEqual([QWEN_WORLD]);
    }
  });

  it('W3. a key both refuse is refused, once at each, and the refusal is handed back', async () => {
    refuses = { [QWEN_WORLD]: 401, [QWEN_CHINA]: 401 };
    const r = await ask('qwen');
    expect(r.status).toBe(401);
    expect(r.text).toContain('invalid_api_key');
    expect(asked.map(a => a.url)).toEqual([QWEN_WORLD, QWEN_CHINA]);
  });

  it('W3. a key made in China is taken to the Chinese address, and the next request goes there first', async () => {
    refuses = { [QWEN_WORLD]: 401 };
    expect((await ask('qwen')).status).toBe(200);
    expect(asked.map(a => a.url)).toEqual([QWEN_WORLD, QWEN_CHINA]);
    expect(asked.every(a => a.auth === `Bearer ${KEYS.qwenApiKey}`)).toBe(true);
    asked = [];
    expect((await ask('qwen')).status).toBe(200);
    expect(asked.map(a => a.url)).toEqual([QWEN_CHINA]);
    // The key replaced by an international one: found again the same way.
    asked = [];
    refuses = { [QWEN_CHINA]: 401 };
    expect((await ask('qwen')).status).toBe(200);
    expect(asked.map(a => a.url)).toEqual([QWEN_CHINA, QWEN_WORLD]);
  });
});
