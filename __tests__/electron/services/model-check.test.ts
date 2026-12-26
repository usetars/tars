/**
 * What Tars reads, for free, to know a model may answer again (electron/services/model-check.ts, BAC-1245).
 *
 * How it fails, written before the code:
 * C1 the read is a paid request, or carries a key, a cookie or a body: anything but a bare HEAD of the address;
 * C2 any answer, a refusal included, is not taken for a network that is back; or no answer is;
 * C3 an agent is read at another provider's address, or one with no address Tars knows, or a bridge on this
 *    computer, which always answers, is taken for reachable;
 * C4 an agent on one of the owner's model servers is read at the vendor's address, not at its server's own list;
 * C6 an agent whose model Tars cannot read is said to be readable (BAC-1254): it would wait for good;
 * C7 a model server whose approval is gone, or one taken out of Tars, is still called; or nothing says what to do;
 * C8 a model server that refuses to list its models is taken for one still down, and its queue waits for good; or one
 *    that is still down, behind a front that answers 5xx, for one that may answer, and a task is spent on it;
 * C5 the reset of a limit is guessed: a window whose reset is past or unknown, or another provider's limit.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const h = vi.hoisted(() => ({ settings: {} as Record<string, unknown>, health: vi.fn(), usage: {} as Record<string, unknown> }));
vi.mock('../../../electron/providers', () => ({
  getProvider: (id: string) => ({ getPtyEnvVars: () => (h.settings[id] ? { ANTHROPIC_BASE_URL: h.settings[id] } : {}) }),
}));
vi.mock('../../../electron/providers/cli-provider', () => ({ readAppSettingsFromDisk: () => h.settings }));
vi.mock('../../../electron/services/inference-endpoints', () => ({
  checkHealth: h.health,
  // As the proxy decides it: no such endpoint, or none approved at the address it has now.
  endpointTarget: (settings: { inferenceEndpoints?: Array<{ id: string; approved: boolean; approvedBaseUrl?: string; baseUrl: string }> }, id: string) => {
    const e = settings.inferenceEndpoints?.find((x) => x.id === id);
    return e?.approved && e.approvedBaseUrl === e.baseUrl ? { baseUrl: e.baseUrl } : { refused: { status: e ? 403 : 404 } };
  },
}));
vi.mock('../../../electron/services/claude-accounts/counters', () => ({ readAccountUsage: () => h.usage }));
vi.mock('../../../electron/services/claude-accounts/switching', () => ({
  usageLimitFrom: (_message: string, usage: { fiveHour?: { resetsAt: number } } | undefined, now: number) => ({
    window: 'fiveHour', resetsAt: usage?.fiveHour && usage.fiveHour.resetsAt * 1000 > now ? usage.fiveHour.resetsAt : Math.floor(now / 1000) + 18_000,
  }),
}));

import { modelReachable, modelAddressOf, limitResetOf } from '../../../electron/services/model-check';
import type { AgentStatus } from '../../../electron/types';

const agent = (over: Partial<AgentStatus>) => ({ id: 'a', ...over }) as unknown as AgentStatus;
const SERVER = { id: 'ep-00000a', name: 'Home', baseUrl: 'https://home.example/v1', approved: true, approvedBaseUrl: 'https://home.example/v1' };
let fetched: ReturnType<typeof vi.fn>;

beforeEach(() => {
  h.settings = {};
  h.usage = {};
  h.health.mockReset();
  fetched = vi.fn(async () => new Response(null, { status: 401 }));
  vi.stubGlobal('fetch', fetched);
});
afterEach(() => vi.unstubAllGlobals());

describe('whether the model may answer again', () => {
  it('C1 and C2: a bare HEAD of the address, whatever it answers', async () => {
    expect(await modelReachable(agent({ provider: 'claude' }))).toBe(true);
    const [url, init] = fetched.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.anthropic.com');
    expect(init.method).toBe('HEAD');
    expect(init.headers).toBeUndefined();
    expect(init.body).toBeUndefined();
    expect(init.redirect).toBe('manual');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('C2: no answer is a network still cut', async () => {
    fetched.mockRejectedValue(new TypeError('fetch failed'));
    expect(await modelReachable(agent({ provider: 'claude' }))).toBe(false);
  });

  it("C3: each at its own provider's address", async () => {
    h.settings = { deepseek: 'https://api.deepseek.example/anthropic' };
    await modelReachable(agent({ provider: 'codex' }));
    await modelReachable(agent({ provider: 'deepseek' }));
    await modelReachable(agent({}));
    expect(fetched.mock.calls.map((c) => c[0])).toEqual(['https://chatgpt.com', 'https://api.deepseek.example', 'https://api.anthropic.com']);
  });

  it('C3: no address known, or a bridge on this computer, says nothing', async () => {
    h.settings = { venice: 'http://127.0.0.1:31416' };
    expect(await modelReachable(agent({ provider: 'venice' }))).toBeUndefined();
    expect(await modelReachable(agent({ provider: 'pi' }))).toBeUndefined();
    expect(fetched).not.toHaveBeenCalled();
  });

  it('C6: which addresses can be read, by the name the owner knows, asking nothing', () => {
    h.settings = {
      venice: 'http://127.0.0.1:31416', deepseek: 'https://api.deepseek.example/anthropic',
      inferenceEndpoints: [{ id: 'ep-00000a', name: 'My server', baseUrl: 'https://private.example/v1' }],
    };
    const address = (over: Partial<AgentStatus>) => modelAddressOf(agent(over));
    expect(address({})).toEqual({ key: 'api.anthropic.com', name: 'api.anthropic.com' });
    expect(address({ provider: 'codex' })?.name).toBe('chatgpt.com');
    expect(address({ provider: 'deepseek' })?.name).toBe('api.deepseek.example');
    expect(address({ provider: 'pi', endpointId: 'ep-00000a' })).toEqual({ key: 'ep-00000a', name: 'My server' });
    expect([address({ provider: 'venice' }), address({ provider: 'pi' }), address({ provider: 'pi', endpointId: 'ep-gone' })]).toEqual([undefined, undefined, undefined]);
    expect(fetched).not.toHaveBeenCalled();
    expect(h.health).not.toHaveBeenCalled();
  });

  it("C4: on one of the owner's model servers, its own list of models", async () => {
    h.settings = { inferenceEndpoints: [SERVER] };
    h.health.mockResolvedValueOnce({ health: { ok: true } }).mockResolvedValueOnce({ health: { ok: false } });
    const on = agent({ provider: 'claude', endpointId: 'ep-00000a' });
    expect(await modelReachable(on)).toBe(true);
    expect(await modelReachable(on)).toBe(false);
    expect(h.health).toHaveBeenCalledWith(h.settings, 'ep-00000a');
    expect(fetched).not.toHaveBeenCalled();
  });

  it('C7: one the owner no longer approves, or took out, is not called, and what to do is said', async () => {
    const on = agent({ provider: 'claude', endpointId: 'ep-00000a' });
    for (const gone of [{ ...SERVER, approved: false }, { ...SERVER, baseUrl: 'https://moved.example/v1' }]) {
      h.settings = { inferenceEndpoints: [gone] };
      expect(await modelReachable(on)).toMatch(/^approve its model server "Home" in Settings/);
    }
    h.settings = { inferenceEndpoints: [] };
    expect(await modelReachable(on)).toMatch(/^choose another model/);
    expect(h.health).not.toHaveBeenCalled();
    expect(fetched).not.toHaveBeenCalled();
  });

  it('C8: one that refuses to list its models may still answer; one that answers 5xx is still down', async () => {
    h.settings = { inferenceEndpoints: [SERVER] };
    for (const [status, read] of [[401, undefined], [404, undefined], [500, false], [503, false]] as const) {
      h.health.mockResolvedValueOnce({ health: { ok: false, status } });
      expect(await modelReachable(agent({ provider: 'claude', endpointId: 'ep-00000a' })), `${status}`).toBe(read);
    }
  });
});

describe('C5: when a limit is over', () => {
  const now = 1_000_000_000;
  const at = (resetsAt: number) => ({ fiveHour: { usedPercentage: 100, resetsAt } });

  it("the reset Tars read for the agent's own account", () => {
    h.usage = { default: at(1_000_500), 'acct-aaaaaa': at(1_000_900) };
    expect(limitResetOf(agent({ provider: 'claude' }), 'x', now)).toBe(1_000_500_000);
    expect(limitResetOf(agent({ provider: 'claude', claudeAccountId: 'acct-aaaaaa' }), 'x', now)).toBe(1_000_900_000);
  });

  it('never a guess', () => {
    expect(limitResetOf(agent({ provider: 'claude' }), 'x', now)).toBeUndefined();
    h.usage = { default: at(999_000) };
    expect(limitResetOf(agent({ provider: 'claude' }), 'x', now)).toBeUndefined();
    h.usage = { default: at(1_000_500) };
    expect(limitResetOf(agent({ provider: 'codex' }), 'x', now)).toBeUndefined();
    expect(limitResetOf(agent({ provider: 'claude', endpointId: 'ep-00000a' }), 'x', now)).toBeUndefined();
  });
});
