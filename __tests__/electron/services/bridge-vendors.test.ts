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
 * W8. A conversation reaches an address that refused the key; or it is kept from the first because the question about the
 *     key was not answered as expected.
 * W9. The address found outlives its key: another key is sent to it with a conversation, unasked.
 * W10. A key no address takes is not said to be refused, to the agent or to Settings; or one no address answered for is.
 * W11. Settings' question sends a conversation, or is asked of a service that has one address.
 * W12. A key saved with a line break inside is quoted in the log or in the answer, by the error of the request it does
 *     not fit.
 *
 * Nobody has seen what these services answer to a real key (HQ's rule of 26/12: the agent goes on all the same, or says
 * plainly what is wrong, never nothing). How that fails, written before the code (2026-12-26):
 * W13. AN AGENT IS SILENT: an answer of 200 that is no model's answer (an error, a page, nothing) comes out as an empty
 *     message, streamed or not.
 * W14. A refusal, an error, or a service that cannot be reached is told with no name, no status or no reason.
 * W15. What is told holds the key: whole, in another form, or because the answer is too long to be read whole.
 * W16. The first address refuses a request, and what the agent is told is not what that address said.
 * W18. A connection cut in the middle of an answer leaves the agent with no word of it.
 * W17. A stream whose lines end in CRLF, which the format allows, is read as nothing.
 * W21. A whole answer is told as an error: its last piece holds an empty message, or some word after the end it announced.
 *      Or an empty message, with no word of an answer, leaves the agent silent.
 *
 * The Chinese address gets a conversation only once it said that it takes the key (HQ's rule of 26/12). How that fails,
 * written before the code (2026-12-26):
 * W22. A 401 IN THE MIDDLE OF A CONVERSATION SENDS IT TO THE OTHER ADDRESS, in the same request or in the next one, before
 *     that address said that it takes the key; or a 403 does.
 * W23. The first refused the key and the second said neither yes nor no: it is sent the conversation all the same; or the
 *     agent does not read that the first refused the key; or it stays refused once the second says yes.
 * W24. The second address is asked about the key for something else than a 401 of the first: 403, 404, 5xx, an outage.
 * W25. A service whose address is in Tars's code answers with a redirect, and the conversation follows it; or the person's
 *     own server no longer may send a request elsewhere.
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
/** The addresses that take the request and never answer. */
let hangs: string[] = [];
/** The words an address answers with, in place of the usual ones. */
let says: Record<string, { body: string; type?: string; cut?: boolean }> = {};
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
      // Where a redirect leads, when the bridge follows it.
      const url = req.url === '/elsewhere' ? 'elsewhere' : String(req.headers['x-meant-for']);
      const body = Buffer.concat(chunks).toString();
      asked.push({ url, auth: req.headers.authorization, model: body ? JSON.parse(body).model : undefined });
      if (body.includes(SAID)) told.push(url);
      if (hangs.includes(url)) return;
      const status = refuses[url] ?? 200;
      if (says[url]) {
        res.writeHead(status, { 'Content-Type': says[url].type ?? 'application/json' });
        if (says[url].cut) res.write(says[url].body, () => setTimeout(() => res.destroy(), 20));
        else res.end(says[url].body);
        return;
      }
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
  hangs = [];
  says = {};
  qwenKey = `${KEYS.qwenApiKey}-${++keys}`;
  box.settings = { ...KEYS, qwenApiKey: qwenKey };
});

/** The services with one address, as Settings names them. */
const ONE_ADDRESS: Array<[string, string, string, string]> = [
  ['nvidia', 'NVIDIA NIM', 'https://integrate.api.nvidia.com/v1', KEYS.nvidiaApiKey],
  ['nous', 'Nous Portal', 'https://inference-api.nousresearch.com/v1', KEYS.nousPortalApiKey],
  ['venice', 'Venice AI', 'https://api.venice.ai/api/v1', KEYS.veniceApiKey],
];
const messageOf = (text: string) => (JSON.parse(text) as { error: { message: string } }).error.message;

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

  it('W5, W14. a refused key is said in Tars\'s words, with the service\'s name, and holds no key', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const [vendor, name, base, key] of ONE_ADDRESS) {
      asked = [];
      refuses = { [chat(base)]: 401 };
      says = { [chat(base)]: { body: JSON.stringify({ error: { message: `Your api key: ****${key.slice(-4)} is invalid` } }) } };
      const r = await ask(vendor);
      expect(r.status).toBe(401);
      expect(messageOf(r.text)).toBe(`Key refused: ${name} does not take the key set in Tars. Paste another in Settings, AI providers, ${name}.`);
      expect(asked).toHaveLength(1);
    }
    expect(JSON.stringify(log.mock.calls)).not.toContain('key-of-');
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

  it.each(ONE_ADDRESS)('W25. %s: a redirect is not followed, and is told with the service\'s name', async (vendor, name, base) => {
    refuses = { [chat(base)]: 307 };
    const r = await ask(vendor);
    expect(told).toEqual([chat(base)]);
    expect(r.status).toBe(307);
    expect(messageOf(r.text)).toContain(`${name} answered HTTP 307`);
  });

  it('W25. the person\'s own server may send the request elsewhere', async () => {
    box.settings = { ...KEYS, customOpenAIBaseUrl: 'https://custom.invalid/v1' };
    refuses = { [chat('https://custom.invalid/v1')]: 307 };
    expect((await ask('custom')).status).toBe(200);
    expect(told).toEqual([chat('https://custom.invalid/v1'), 'elsewhere']);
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

  /** Every answer to the question about the key that is neither a list nor a refused key. */
  const UNEXPECTED: Array<[string, () => void]> = [
    ...[307, 403, 404, 429, 500].map((status): [string, () => void] => [`HTTP ${status}`, () => { refuses = { [models(WORLD)]: status }; }]),
    ['a cut connection', () => { silent = [models(WORLD)]; }],
    ['no answer in time', () => { hangs = [models(WORLD)]; }],
  ];

  it.each(UNEXPECTED)('W8, W10, W24. the question answered by %s: the agent works all the same, at the first address, which is kept', async (_what, set) => {
    const after = AbortSignal.timeout.bind(AbortSignal);
    const soon = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => after(100));
    set();
    try {
      expect((await ask('qwen')).status).toBe(200);
      expect(told).toEqual([chat(WORLD)]);
      expect(urls()).not.toContain(models(CHINA));
      asked = [];
      expect((await ask('qwen')).status).toBe(200);
      expect(urls(), 'it took the conversation: not asked about the key again').toEqual([chat(WORLD)]);
    } finally { soon.mockRestore(); }
  });

  it.each([['no list', '{}'], ['an empty list', '{"object":"list","data":[]}'], ['a page', '<html>hello</html>'], ['nothing', '']])('W8. the question answered by 200 and %s: the agent works all the same', async (_what, body) => {
    says = { [models(WORLD)]: { body } };
    expect((await ask('qwen')).status).toBe(200);
    expect(told).toEqual([chat(WORLD)]);
  });

  it.each([401, 403])('W22. the first address refuses only once it is talked to (%s): the second is asked nothing and sent nothing', async (status) => {
    refuses = { [models(WORLD)]: 500, [chat(WORLD)]: status };
    for (let i = 0; i < 2; i++) {
      asked = [];
      expect((await ask('qwen')).status).toBe(status);
      expect(urls()).toEqual([models(WORLD), chat(WORLD)]);
    }
    expect(told).toEqual([chat(WORLD), chat(WORLD)]);
  });

  it('W3, W22. refused in the middle of a conversation: the next request asks about the key first, and goes to the second once it said yes', async () => {
    expect((await ask('qwen')).status).toBe(200);
    asked = [];
    told = [];
    refuses = { [models(WORLD)]: 401, [chat(WORLD)]: 401 };
    expect((await ask('qwen')).status).toBe(401);
    expect(urls()).toEqual([chat(WORLD)]);
    asked = [];
    expect((await ask('qwen')).status).toBe(200);
    expect(urls()).toEqual([models(WORLD), models(CHINA), chat(CHINA)]);
    expect(told).toEqual([chat(WORLD), chat(CHINA)]);
  });

  it.each([307, 403, 404, 429, 500, 0])('W23. the first refuses the key at the question, the second answers HTTP %s (0: nothing): nothing is sent, and the agent reads the first\'s refusal', async (status) => {
    refuses = { [models(WORLD)]: 401, [models(CHINA)]: status };
    if (!status) silent = [models(CHINA)];
    const r = await ask('qwen');
    expect(r.status).toBe(503);
    expect(messageOf(r.text)).toMatch(/^Qwen's international address refused the key.*China has not said that it takes it/);
    expect(messageOf(r.text)).toContain('Settings, AI providers');
    expect(told).toEqual([]);
    // It says yes: the next request goes.
    silent = [];
    refuses = { [models(WORLD)]: 401 };
    expect((await ask('qwen')).status).toBe(200);
    expect(told).toEqual([chat(CHINA)]);
  });

  it('W14, W15, W16. the first refuses once talked to: the agent reads what it said, without the key', async () => {
    refuses = { [models(WORLD)]: 500, [chat(WORLD)]: 403 };
    says = { [chat(WORLD)]: { body: JSON.stringify({ code: 'AccessDenied', message: `This account has no access to the model (${qwenKey})` }) } };
    const r = await ask('qwen');
    expect(r.status).toBe(403);
    expect(messageOf(r.text)).toMatch(/^Qwen refused the request \(HTTP 403\).*no access to the model/);
    expect(messageOf(r.text)).toContain('Settings, AI providers');
    expect(r.text).not.toContain('key-of-');
    refuses = { [models(WORLD)]: 500, [chat(WORLD)]: 401 };
    says = {};
    const refused = await ask('qwen');
    expect(refused.status).toBe(401);
    expect(messageOf(refused.text)).toMatch(/^Key refused: Qwen/);
    expect(told).toEqual([chat(WORLD), chat(WORLD)]);
  });

  it('W13. an answer that is no model\'s keeps no address: the key is asked about again', async () => {
    refuses = { [models(WORLD)]: 500 };
    says = { [chat(WORLD)]: { body: '{"code":"InvalidApiKey","message":"no such key"}' } };
    expect((await ask('qwen')).status).toBe(502);
    asked = [];
    says = {};
    expect((await ask('qwen')).status).toBe(200);
    expect(urls()).toEqual([models(WORLD), chat(WORLD)]);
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
    silent = [];
    refuses = { [models(WORLD)]: 401, [models(CHINA)]: 403 };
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

describe('what an agent is told when a service gives no answer', () => {
  const SERVICES: Array<[string, string, string, () => string]> = [
    ...ONE_ADDRESS.map(([vendor, name, base, key]): [string, string, string, () => string] => [vendor, name, base, () => key]),
    ['qwen', 'Qwen', WORLD, () => qwenKey],
  ];
  const streamed = (vendor: string) => ask(vendor, { model: 'm', max_tokens: 10, stream: true, messages: [{ role: 'user', content: SAID }] });
  const events = (text: string) => text.split('\n\n').filter(Boolean).map((e) => ({
    event: /^event: (.*)$/m.exec(e)?.[1], data: JSON.parse(/^data: (.*)$/m.exec(e)?.[1] ?? '{}') as { error?: { message: string }; delta?: { text?: string } },
  }));

  it.each(SERVICES)('W14, W15. %s: an error is told with its name, its status and its words, without the key', async (vendor, name, base, key) => {
    for (const status of [400, 404, 429, 500, 503]) {
      refuses = { [chat(base)]: status };
      says = { [chat(base)]: { body: `{"error":{"message":"why it failed, for ${key()}"}}` } };
      const r = await ask(vendor);
      expect(r.status).toBe(status);
      expect(messageOf(r.text)).toContain(`${name} answered HTTP ${status}: `);
      expect(messageOf(r.text)).toContain('why it failed');
      expect(r.text).not.toContain('key-of-');
    }
    refuses = { [chat(base)]: 500 };
    says = { [chat(base)]: { body: '' } };
    expect(messageOf((await ask(vendor)).text)).toBe(`${name} answered HTTP 500, with no reason.`);
  });

  it.each(SERVICES)('W14. %s: access refused (403) says what to look at', async (vendor, name, base) => {
    refuses = { [chat(base)]: 403 };
    says = { [chat(base)]: { body: '{"error":{"message":"not open to this account"}}' } };
    const r = await ask(vendor);
    // Qwen's first address took the key at the question, so the other one is not tried.
    expect(r.status).toBe(403);
    expect(messageOf(r.text)).toMatch(/refused the request \(HTTP 403\).*not open to this account/);
    expect(messageOf(r.text)).toContain(name);
    expect(messageOf(r.text)).toContain('Settings, AI providers');
  });

  it('W15. a key in another form, or an answer too long to read whole: its words are left out, and that is said', async () => {
    const at = chat(ONE_ADDRESS[0][2]);
    refuses = { [at]: 500 };
    for (const body of [Buffer.from(`oops ${KEYS.nvidiaApiKey} oops`).toString('base64'), `oops ${encodeURIComponent(KEYS.nvidiaApiKey).replace(/-/g, '%2D')}`, `${'x'.repeat(300 * 1024)}${KEYS.nvidiaApiKey}`]) {
      says = { [at]: { body } };
      const said = messageOf((await ask('nvidia')).text);
      expect(said).toMatch(/^NVIDIA NIM answered HTTP 500\. Its words are not shown/);
      expect(said.length).toBeLessThan(300);
    }
  });

  it.each(SERVICES)('W14. %s: one that cannot be reached is named', async (vendor, name, base) => {
    silent = [chat(base)];
    const r = await ask(vendor);
    expect(r.status).toBe(502);
    expect(messageOf(r.text)).toMatch(new RegExp(`^${name} could not be reached`));
  });

  /** Answers of 200 that no model wrote, and what must be told of each. */
  const NOT_AN_ANSWER: Array<[string, string, string | undefined, RegExp]> = [
    ['an error', '{"error":{"message":"the balance is empty"}}', undefined, /the balance is empty/],
    ['a code and a message', '{"code":"InvalidApiKey","message":"no such key"}', undefined, /no such key/],
    ['a page', '<html>maintenance</html>', 'text/html', /maintenance/],
    ['nothing', '', undefined, /no reason/],
    ['no choice', '{"choices":[]}', undefined, /choices/],
  ];
  describe.each(NOT_AN_ANSWER)('W13. 200 and %s', (_what, body, type, reason) => {
    it.each(SERVICES)('%s: the agent is told', async (vendor, name, base) => {
      says = { [chat(base)]: { body, type } };
      const plain = await ask(vendor);
      expect(plain.status).toBe(502);
      expect(messageOf(plain.text)).toMatch(reason);
      expect(messageOf(plain.text)).toContain(`${name} gave no model's answer`);
      const last = events((await streamed(vendor)).text).at(-1)!;
      expect(last.event).toBe('error');
      expect(last.data.error!.message).toMatch(reason);
      expect(last.data.error!.message).toContain(name);
    });
  });

  it('W13, W15. an error inside a stream, before or after some words, is told without the key', async () => {
    const at = chat(ONE_ADDRESS[0][2]);
    const words = 'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n';
    const error = `data: {"error":{"message":"overloaded, ${KEYS.nvidiaApiKey}"}}\n\n`;
    for (const body of [error, words + error, `${words}${error}data: [DONE]\n\n`]) {
      says = { [at]: { body, type: 'text/event-stream' } };
      const text = (await streamed('nvidia')).text;
      expect(events(text).at(-1)).toMatchObject({ event: 'error', data: { error: { message: expect.stringContaining('overloaded') } } });
      expect(text).not.toContain('event: message_stop');
      expect(text).not.toContain('key-of-');
    }
  });

  it('W13. an error in a stream in another shape than OpenAI\'s, or that is not JSON, is told with its words', async () => {
    const at = chat(ONE_ADDRESS[0][2]);
    for (const [body, reason] of [
      ['id:1\nevent:error\n:HTTP_STATUS/400\ndata:{"code":"InvalidParameter","message":"no such model"}\n\n', 'no such model'],
      ['data: upstream timed out\n\n', 'upstream timed out'],
    ]) {
      says = { [at]: { body, type: 'text/event-stream' } };
      expect(events((await streamed('nvidia')).text).at(-1)).toMatchObject({ event: 'error', data: { error: { message: expect.stringContaining(reason) } } });
    }
  });

  it('W13. such an error after some words does not pass for the end of the answer', async () => {
    const at = chat(ONE_ADDRESS[0][2]);
    const words = 'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n';
    for (const error of [`{"code":"Throttled","message":"slow down, ${KEYS.nvidiaApiKey}"}`, '{"choices":[],"message":"slow down"}']) {
      says = { [at]: { body: `${words}data: ${error}\n\ndata: [DONE]\n\n`, type: 'text/event-stream' } };
      const text = (await streamed('nvidia')).text;
      expect(events(text).at(-1), error).toMatchObject({ event: 'error', data: { error: { message: expect.stringContaining('slow down') } } });
      expect(text).not.toContain('event: message_stop');
      expect(text).not.toContain('key-of-');
    }
    // The count of tokens that ends a stream has no choice either, and is no error.
    says = { [at]: { body: `${words}data: {"choices":[],"usage":{"completion_tokens":3}}\n\ndata: [DONE]\n\n`, type: 'text/event-stream' } };
    expect(events((await streamed('nvidia')).text).at(-1)).toMatchObject({ event: 'message_stop' });
  });

  it.each([
    ['an empty message', '{"message":"","usage":{"completion_tokens":3}}'],
    ['an empty message and an empty list of choices', '{"choices":[],"message":"","usage":{"completion_tokens":3}}'],
    ['a word on how it went', '{"message":"success","usage":{"completion_tokens":3}}'],
  ])('W21. an answer whose last piece holds %s ends as any other', async (_what, last) => {
    says = { [chat(ONE_ADDRESS[0][2])]: {
      body: `data: {"choices":[{"delta":{"content":"Hello"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: ${last}\n\ndata: [DONE]\n\n`,
      type: 'text/event-stream',
    } };
    const { text } = await streamed('nvidia');
    expect(text).not.toContain('event: error');
    expect(events(text).at(-1)).toMatchObject({ event: 'message_stop' });
    expect(text).toContain('"output_tokens":3');
  });

  it('W21. an empty message ends an answer that announced no end, and is told when no answer came', async () => {
    const at = chat(ONE_ADDRESS[0][2]);
    says = { [at]: { body: 'data: {"choices":[{"delta":{"content":"Hello"}}]}\n\ndata: {"message":""}\n\ndata: [DONE]\n\n', type: 'text/event-stream' } };
    expect(events((await streamed('nvidia')).text).at(-1)).toMatchObject({ event: 'message_stop' });
    says = { [at]: { body: 'data: {"message":""}\n\ndata: [DONE]\n\n', type: 'text/event-stream' } };
    expect(events((await streamed('nvidia')).text).at(-1)).toMatchObject({ event: 'error' });
  });

  it('W18. a connection cut in the middle of an answer is told, streamed or not', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const at = chat(ONE_ADDRESS[0][2]);
    says = { [at]: { body: 'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n', type: 'text/event-stream', cut: true } };
    expect(events((await streamed('nvidia')).text).at(-1)).toMatchObject({ event: 'error', data: { error: { message: expect.stringMatching(/^NVIDIA NIM stopped in the middle/) } } });
    says = { [at]: { body: '{"choices":[', cut: true } };
    const r = await ask('nvidia');
    expect(r.status).toBe(502);
    expect(messageOf(r.text)).toMatch(/^NVIDIA NIM stopped in the middle/);
    log.mockRestore();
  });

  it('W17. a stream with CRLF line ends is read, wherever the network cuts it', async () => {
    const lines = 'data: {"choices":[{"delta":{"content":"Hello"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
    for (const body of [lines, lines.replace(/\n/g, '\r\n')]) {
      says = { [chat(ONE_ADDRESS[0][2])]: { body, type: 'text/event-stream' } };
      const got = events((await streamed('nvidia')).text);
      expect(got.map((e) => e.data.delta?.text ?? '').join('')).toBe('Hello');
      expect(got.at(-1)!.event).toBe('message_stop');
    }
  });
});
