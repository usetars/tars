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
 *     then goes on asking which address takes it.
 * W4. The second address is asked for something else than a refused key: a full account, a wrong model, an answer.
 * W5. The answer Tars hands back, or its log, holds the key.
 * W6. A key taken away between two requests: the vendor is still asked, with no key or with the old one.
 * W7. An error on a block Tars cannot translate names Venice to a person who uses another service.
 * W8. A CONVERSATION REACHES AN ADDRESS THAT HAS NOT TAKEN THE KEY: to find which one does, after a key that ran out
 *     where it was taken, on an address that does not say (an error, no answer), or by a redirect.
 * W9. The address found outlives its key: another key is sent to it with a conversation, unasked.
 * W10. A key no address takes is not said to be refused, to the agent or to Settings; or one no address answered for is.
 * W11. Settings' question sends a conversation, or is asked of a service that has one address.
 * W12. A key saved with a line break inside is quoted in the log or in the answer, by the error of the request it does
 *     not fit.
 */

const TOKEN = 'b'.repeat(64);
const BRIDGE_PORT = 31894;
const KEYS = { veniceApiKey: 'key-of-venice', qwenApiKey: 'key-of-qwen', nvidiaApiKey: 'key-of-nvidia', nousPortalApiKey: 'key-of-nous' };
const WORLD = 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1';
const CHINA = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
const models = (base: string) => `${base}/models`;
const chat = (base: string) => `${base}/chat/completions`;
const SAID = 'what the person wrote';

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
/** The addresses that were sent the conversation, whatever the route. */
let told: string[] = [];
/** The status an address answers with; 200 when it is not here. */
let refuses: Record<string, number> = {};
/** The addresses that do not answer at all. */
let silent: string[] = [];
/** Qwen's key of the test: a new one each time, as the bridge keeps the address of the last. */
let qwenKey = '';
let keys = 0;
const realFetch = globalThis.fetch;

const ask = async (vendor: string, body: object = { model: 'm', max_tokens: 10, messages: [{ role: 'user', content: SAID }] }) => {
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
      const body = Buffer.concat(chunks).toString();
      asked.push({ url, auth: req.headers.authorization, model: body ? JSON.parse(body).model : undefined });
      if (body.includes(SAID)) told.push(url);
      const status = refuses[url] ?? 200;
      res.writeHead(status, { 'Content-Type': 'application/json', ...(status === 307 ? { Location: '/elsewhere' } : {}) });
      res.end(JSON.stringify(status === 200
        ? { id: 'c1', choices: [{ message: { role: 'assistant', content: 'Hello' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }
        : { error: { code: status === 401 ? 'invalid_api_key' : 'refused', message: `refused ${status}` } }));
    });
  });
  await new Promise<void>(r => standIn.listen(0, '127.0.0.1', r));
  standInUrl = `http://127.0.0.1:${(standIn.address() as AddressInfo).port}/`;
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => silent.includes(url)
    ? Promise.reject(new TypeError('fetch failed'))
    : realFetch(standInUrl, { ...init, headers: { ...(init.headers as Record<string, string>), 'x-meant-for': url } }));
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
  told = [];
  refuses = {};
  silent = [];
  qwenKey = `${KEYS.qwenApiKey}-${++keys}`;
  box.settings = { ...KEYS, qwenApiKey: qwenKey };
});

describe('each vendor at its own address, with its own key', () => {
  it.each([
    ['nvidia', 'https://integrate.api.nvidia.com/v1/chat/completions', KEYS.nvidiaApiKey],
    ['nous', 'https://inference-api.nousresearch.com/v1/chat/completions', KEYS.nousPortalApiKey],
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

  it.each([['nvidia', 'nvidiaApiKey'], ['qwen', 'qwenApiKey'], ['custom', 'customOpenAIApiKey']])('W12. %s: a key with a line break inside is refused here, and never quoted', async (vendor, field) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    box.settings = { ...KEYS, customOpenAIBaseUrl: 'https://custom.invalid/v1', [field]: 'key-of-\nsomebody' };
    const r = await ask(vendor);
    expect(r.status).toBe(401);
    expect(JSON.parse(r.text).error.message).toMatch(/^Key refused/);
    expect(asked).toEqual([]);
    expect(r.text + JSON.stringify(log.mock.calls)).not.toMatch(/key-of-|somebody/);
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
  const urls = () => asked.map(a => a.url);

  it('W1, W2, W3. asked without a word which one takes the key, then talked to there, and there alone from then on', async () => {
    expect((await ask('qwen')).status).toBe(200);
    expect(asked).toEqual([
      { url: models(WORLD), auth: `Bearer ${qwenKey}`, model: undefined },
      { url: chat(WORLD), auth: `Bearer ${qwenKey}`, model: 'm' },
    ]);
    asked = [];
    expect((await ask('qwen')).status).toBe(200);
    expect(urls()).toEqual([chat(WORLD)]);
  });

  it('W3, W8. a key made in China: the Chinese address alone is talked to', async () => {
    refuses = { [models(WORLD)]: 401, [chat(WORLD)]: 401 };
    expect((await ask('qwen')).status).toBe(200);
    expect(urls()).toEqual([models(WORLD), models(CHINA), chat(CHINA)]);
    expect(asked.every(a => a.auth === `Bearer ${qwenKey}`)).toBe(true);
    asked = [];
    expect((await ask('qwen')).status).toBe(200);
    expect(urls()).toEqual([chat(CHINA)]);
    expect(told).toEqual([chat(CHINA), chat(CHINA)]);
  });

  it('W8, W10. a key neither takes: the agent is told so, and nobody is sent the conversation', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    refuses = { [models(WORLD)]: 401, [models(CHINA)]: 401 };
    const r = await ask('qwen');
    expect(r.status).toBe(401);
    expect(JSON.parse(r.text).error.message).toMatch(/^Key refused/);
    expect(urls()).toEqual([models(WORLD), models(CHINA)]);
    expect(told).toEqual([]);
    // W5.
    expect(r.text + JSON.stringify(log.mock.calls)).not.toContain('key-of-');
    log.mockRestore();
  });

  it('W8, W10. a key that ran out where it was taken: refused, and the other address is never sent the conversation', async () => {
    expect((await ask('qwen')).status).toBe(200);
    asked = [];
    told = [];
    refuses = { [models(WORLD)]: 401, [chat(WORLD)]: 401, [models(CHINA)]: 401, [chat(CHINA)]: 401 };
    const first = await ask('qwen');
    expect(first.status).toBe(401);
    expect(JSON.parse(first.text).error.message).toMatch(/^Key refused/);
    expect(urls()).toEqual([chat(WORLD)]);
    // Asked again from the start, without a word.
    asked = [];
    told = [];
    expect((await ask('qwen')).status).toBe(401);
    expect(urls()).toEqual([models(WORLD), models(CHINA)]);
    expect(told).toEqual([]);
  });

  it('W9. another key: the address of the last one is forgotten, and asked for again', async () => {
    expect((await ask('qwen')).status).toBe(200);
    asked = [];
    told = [];
    box.settings = { ...KEYS, qwenApiKey: `${qwenKey}-china` };
    refuses = { [models(WORLD)]: 401, [chat(WORLD)]: 401 };
    expect((await ask('qwen')).status).toBe(200);
    expect(urls()).toEqual([models(WORLD), models(CHINA), chat(CHINA)]);
    expect(told).toEqual([chat(CHINA)]);
  });

  it('W4, W8, W10. an address that does not say: nothing more is sent, the key is not called refused, and it is asked again', async () => {
    for (const status of [307, 403, 404, 429, 500]) {
      asked = [];
      refuses = { [models(WORLD)]: status };
      const r = await ask('qwen');
      expect(r.status, String(status)).toBe(502);
      expect(r.text).toContain(String(status));
      expect(r.text).not.toContain('Key refused');
      expect(urls()).toEqual([models(WORLD)]);
    }
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    refuses = {};
    silent = [models(WORLD)];
    asked = [];
    const r = await ask('qwen');
    expect(r.status).toBe(500);
    expect(r.text).not.toContain('Key refused');
    expect(asked).toEqual([]);
    expect(told).toEqual([]);
    log.mockRestore();
    silent = [];
    expect((await ask('qwen')).status).toBe(200);
    expect(told).toEqual([chat(WORLD)]);
  });

  it('W4, W8. an answer that is no refused key is handed back from the address that took it, a redirect included', async () => {
    expect((await ask('qwen')).status).toBe(200);
    for (const status of [307, 400, 403, 404, 429, 500]) {
      asked = [];
      refuses = { [chat(WORLD)]: status };
      expect((await ask('qwen')).status).toBe(status);
      expect(urls()).toEqual([chat(WORLD)]);
    }
  });
});

describe('what Settings is told of a key', () => {
  const state = (field: string) => bridge.keyStateOf(field, box.settings);

  it('W10, W11. taken, refused by both, or not known, without a word sent', async () => {
    expect(await state('qwenApiKey')).toBe('accepted');
    // Kept: the agents' first request goes straight there.
    expect((await ask('qwen')).status).toBe(200);
    expect(asked.map(a => a.url)).toEqual([models(WORLD), chat(WORLD)]);
    told = [];
    box.settings = { ...KEYS, qwenApiKey: `${qwenKey}-bad` };
    refuses = { [models(WORLD)]: 401, [models(CHINA)]: 401 };
    expect(await state('qwenApiKey')).toBe('refused');
    refuses = { [models(WORLD)]: 500 };
    expect(await state('qwenApiKey')).toBe('unknown');
    silent = [models(WORLD)];
    expect(await state('qwenApiKey')).toBe('unknown');
    box.settings = { ...KEYS, qwenApiKey: 'key-of-\nsomebody' };
    expect(await state('qwenApiKey')).toBe('refused');
    expect(told).toEqual([]);
  });

  it('W11. not asked with no key, of a service with one address, or of what is no service', async () => {
    box.settings = { ...KEYS, qwenApiKey: '' };
    for (const field of ['qwenApiKey', 'nvidiaApiKey', 'nousPortalApiKey', 'veniceApiKey', 'customOpenAIApiKey', 'slackBotToken', 'constructor']) {
      expect(await state(field), field).toBe('unknown');
    }
    expect(asked).toEqual([]);
  });
});
