import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Slack and Discord send: an orchestrator writes, a worker answers only where a person wrote to it (2.1.3).
 *
 * POST /api/slack/send and POST /api/discord/send, what send_slack and send_discord call, read no caller and no
 * role: any worker holding its own token could post in the Slack channel of the Settings or in any Discord channel
 * the bot may write to. The rule, the same as BAC-1243's: an orchestrator (the project's orchestrator, or a chat's
 * runner) writes as before; the lone agent of a project that has no orchestrator writes as before; a worker of a
 * project that has one answers only in the Slack channel and thread, or the Discord channel, where a person last
 * wrote to it, and nowhere else; Tars's own pass (the super chat) writes as before; a caller with no agent behind it
 * (the shared token) is refused.
 *
 * How it fails, written before the fix (2026-12-26):
 * 1. A worker of a project with an orchestrator posts on Slack and Discord: taken (200) and sent.
 * 2. A worker whose last inbox message is from an agent or from Tars, or names no channel, posts anyway.
 * 3. A worker answering a Slack message is posted in the context's channel and thread, or the Settings' channel,
 *    instead of the channel and thread the person wrote in; a body naming another channel wins.
 * 4. A worker answering a Discord message posts in the body's `channel_id` instead of the channel the person wrote
 *    in; or a worker whose person wrote on Slack answers on Discord, or the reverse.
 * 5. The orchestrator, the lone agent of a project without one, or Tars's own pass is refused, or loses where it
 *    may write (the context's channel and thread, the body's channel_id, the Settings' channel).
 * 6. A caller with no agent behind it (the shared token) posts.
 * 7. The refusal is not a 403, or does not say to ask the orchestrator.
 * 8. The refusal sends the agent to nobody: it says to ask the orchestrator in a project that has none (a chat's
 *    runner left without one, or another project's orchestrator, is none), where only the user can make one; or it
 *    says there is none where there is one; or it speaks of a project to a caller that is no agent.
 *
 * The real routes, the real rights, the real role rule. Mocked: the agent registry, the inbox (the messages Tars
 * kept), the Slack client and Discord's send. Nothing here reaches Slack or Discord.
 */

vi.mock('../../../../electron/core/agent-manager', () => ({ agents: new Map() }));
const inbox = vi.hoisted(() => new Map<string, Array<{ sender: unknown; text?: string }>>());
vi.mock('../../../../electron/services/agent-inbox', () => ({
  agentInbox: () => ({ list: (agentId: string) => inbox.get(agentId) ?? [] }),
}));
const mockSendDiscord = vi.hoisted(() => vi.fn());
vi.mock('../../../../electron/services/discord-bot', () => ({
  sendDiscordMessage: (...args: unknown[]) => mockSendDiscord(...args),
}));

import { registerSlackRoutes } from '../../../../electron/services/api-routes/slack-routes';
import { registerDiscordRoutes } from '../../../../electron/services/api-routes/discord-routes';
import { agents } from '../../../../electron/core/agent-manager';
import type { RouteApp, RouteContext, RouteRequest } from '../../../../electron/services/api-routes/types';
import type { AgentStatus, AppSettings } from '../../../../electron/types';

const mockPostMessage = vi.fn();
let ctx: RouteContext;

function makeRouteApp(): RouteApp {
  const app: RouteApp = {
    routes: [],
    add(method, pattern, handler) { this.routes.push({ method, pattern, handler }); },
    get(pattern, handler) { this.add('GET', pattern, handler); },
    post(pattern, handler) { this.add('POST', pattern, handler); },
    put(pattern, handler) { this.add('PUT', pattern, handler); },
    delete(pattern, handler) { this.add('DELETE', pattern, handler); },
  };
  return app;
}

function agent(id: string, fields: Partial<AgentStatus> = {}): AgentStatus {
  const record = {
    id, name: id, status: 'idle', projectPath: '/projects/alpha', skills: [], output: [],
    lastActivity: new Date().toISOString(), provider: 'claude', permissionMode: 'bypass', role: 'worker', ...fields,
  } as AgentStatus;
  agents.set(id, record);
  return record;
}

const fromPerson = (sender: Record<string, unknown>) => ({ sender: { kind: 'channel', ...sender }, text: 'hello' });

type Caller = { callerAgentId?: string; internal?: boolean };
async function send(
  route: '/api/slack/send' | '/api/discord/send', body: Record<string, unknown>, caller: Caller = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const app = makeRouteApp();
  if (route === '/api/slack/send') registerSlackRoutes(app, ctx);
  else registerDiscordRoutes(app, ctx);
  const sendJson = vi.fn();
  await app.routes[0].handler({ body, params: {}, ...caller } as unknown as RouteRequest, sendJson, ctx);
  const [answer, status] = sendJson.mock.calls[0] as [Record<string, unknown>, number | undefined];
  return { status: status ?? 200, body: answer ?? {} };
}

beforeEach(() => {
  agents.clear();
  inbox.clear();
  mockPostMessage.mockReset().mockResolvedValue(undefined);
  mockSendDiscord.mockReset().mockResolvedValue({ ok: true });
  ctx = {
    mainWindow: null,
    appSettings: { slackChannelId: 'C-SETTINGS', discordChannelId: 'D-SETTINGS' } as unknown as AppSettings,
    getAppSettings: () => ctx.appSettings,
    getTelegramBot: () => null,
    getSlackApp: () => ({ client: { chat: { postMessage: mockPostMessage } } }) as never,
    slackResponseChannel: null,
    slackResponseThreadTs: null,
    handleStatusChangeNotificationCallback: vi.fn(),
    sendNotificationCallback: vi.fn(),
    initAgentPtyCallback: vi.fn(),
    agentStatusEmitter: {} as never,
  } as unknown as RouteContext;
});

describe('a worker of a project with an orchestrator', () => {
  beforeEach(() => {
    agent('lead', { role: 'orchestrator' });
    agent('worker');
  });

  it('1. posts nowhere, on Slack or Discord, without a channel message from a person, and says to ask the orchestrator', async () => {
    for (const route of ['/api/slack/send', '/api/discord/send'] as const) {
      const { status, body } = await send(route, { message: 'hello' }, { callerAgentId: 'worker' });
      expect(status, route).toBe(403);
      expect(String(body.error), route).toMatch(/orchestrator/i);
      expect(String(body.error), route).toMatch(/ask/i);
    }
    expect(mockPostMessage).not.toHaveBeenCalled();
    expect(mockSendDiscord).not.toHaveBeenCalled();
  });

  it('2. posts nowhere when its last inbox message is from an agent or from Tars, or names no channel', async () => {
    for (const entry of [
      { sender: { kind: 'agent', id: 'lead' } },
      { sender: { kind: 'tars' } },
      fromPerson({ channel: 'Slack' }),
    ]) {
      inbox.set('worker', [entry]);
      expect((await send('/api/slack/send', { message: 'hi' }, { callerAgentId: 'worker' })).status, JSON.stringify(entry)).toBe(403);
      expect((await send('/api/discord/send', { message: 'hi' }, { callerAgentId: 'worker' })).status, JSON.stringify(entry)).toBe(403);
    }
    expect(mockPostMessage).not.toHaveBeenCalled();
    expect(mockSendDiscord).not.toHaveBeenCalled();
  });

  it('3. answers in the Slack channel and thread a person last wrote it from, whatever the body or ctx says', async () => {
    inbox.set('worker', [fromPerson({ channel: 'Slack', channelId: 'C-PERSON', threadTs: 'T-PERSON' })]);
    ctx.slackResponseChannel = 'C-CTX';
    ctx.slackResponseThreadTs = 'T-CTX';
    const { status, body } = await send(
      '/api/slack/send', { message: 'answer', channel: 'C-BODY', thread_ts: 'T-BODY' }, { callerAgentId: 'worker' },
    );
    expect(status, JSON.stringify(body)).toBe(200);
    expect(mockPostMessage).toHaveBeenCalledTimes(1);
    expect(mockPostMessage.mock.calls[0][0]).toMatchObject({ channel: 'C-PERSON', thread_ts: 'T-PERSON' });
    // A person wrote on Slack: Discord stays closed to that worker.
    expect((await send('/api/discord/send', { message: 'x', channel_id: 'D-PERSON' }, { callerAgentId: 'worker' })).status).toBe(403);
    expect(mockSendDiscord).not.toHaveBeenCalled();
  });

  it('4. answers in the Discord channel a person last wrote it from, and a channel_id in the body does not win', async () => {
    inbox.set('worker', [fromPerson({ channel: 'Discord', channelId: 'D-PERSON' })]);
    const { status, body } = await send(
      '/api/discord/send', { message: 'answer', channel_id: 'D-OTHER' }, { callerAgentId: 'worker' },
    );
    expect(status, JSON.stringify(body)).toBe(200);
    expect(mockSendDiscord).toHaveBeenCalledTimes(1);
    expect(mockSendDiscord.mock.calls[0][2]).toBe('D-PERSON');
    // A person wrote on Discord: Slack stays closed to that worker.
    expect((await send('/api/slack/send', { message: 'x' }, { callerAgentId: 'worker' })).status).toBe(403);
    expect(mockPostMessage).not.toHaveBeenCalled();
  });
});

describe('8. the refusal says whom to ask', () => {
  const ASK = "ask the project's orchestrator";
  const NONE = 'this project has no orchestrator: the user can make one in the Agents page of Tars';
  const refusals = async (caller: Caller) => {
    const said: string[] = [];
    for (const route of ['/api/slack/send', '/api/discord/send'] as const) {
      const { status, body } = await send(route, { message: 'hello' }, caller);
      expect(status, route).toBe(403);
      said.push(String(body.error));
    }
    return said;
  };

  it('the orchestrator, where the project has one', async () => {
    agent('lead', { role: 'orchestrator' });
    agent('worker');
    for (const said of await refusals({ callerAgentId: 'worker' })) {
      expect(said).toContain(ASK);
      expect(said).not.toContain('has no orchestrator');
    }
  });

  it('the user, where it has none: neither a chat\'s runner nor another project\'s orchestrator is one', async () => {
    agent('worker');
    agent('other', { projectPath: '/projects/beta', role: 'orchestrator' });
    for (const beside of [{}, { kind: 'chat' as const, chatId: 'c-1' }]) {
      agent('second', beside);
      for (const said of await refusals({ callerAgentId: 'worker' })) {
        expect(said, JSON.stringify(beside)).toContain(NONE);
        expect(said, JSON.stringify(beside)).not.toContain(ASK);
      }
    }
  });

  it('nobody, to a caller that is no agent', async () => {
    agent('lead', { role: 'orchestrator' });
    for (const said of [...await refusals({}), ...await refusals({ callerAgentId: 'ghost' })]) {
      expect(said).not.toContain(ASK);
      expect(said).not.toContain('this project');
    }
  });
});

describe('who keeps writing as before', () => {
  it('5. the orchestrator, with the context channel and thread, the body channel_id and the Settings channel', async () => {
    agent('lead', { role: 'orchestrator' });
    agent('worker');
    ctx.slackResponseChannel = 'C-CTX';
    ctx.slackResponseThreadTs = 'T-CTX';
    expect((await send('/api/slack/send', { message: 'hello' }, { callerAgentId: 'lead' })).status).toBe(200);
    expect(mockPostMessage.mock.calls[0][0]).toMatchObject({ channel: 'C-CTX', thread_ts: 'T-CTX' });
    expect((await send('/api/discord/send', { message: 'hello', channel_id: 'D-BODY' }, { callerAgentId: 'lead' })).status).toBe(200);
    expect(mockSendDiscord.mock.calls[0][2]).toBe('D-BODY');
    ctx.slackResponseChannel = null;
    ctx.slackResponseThreadTs = null;
    expect((await send('/api/slack/send', { message: 'hello' }, { callerAgentId: 'lead' })).status).toBe(200);
    expect(mockPostMessage.mock.calls[1][0]).toMatchObject({ channel: 'C-SETTINGS' });
  });

  it('5. a chat\'s runner, which has the orchestrator\'s powers', async () => {
    agent('lead', { role: 'orchestrator' });
    agent('runner', { kind: 'chat', chatId: 'c-1' });
    expect((await send('/api/slack/send', { message: 'hello' }, { callerAgentId: 'runner' })).status).toBe(200);
    expect((await send('/api/discord/send', { message: 'hello' }, { callerAgentId: 'runner' })).status).toBe(200);
    expect(mockPostMessage).toHaveBeenCalledTimes(1);
    expect(mockSendDiscord).toHaveBeenCalledTimes(1);
  });

  it('5. the lone agent of a project without an orchestrator', async () => {
    agents.clear();
    agent('solo', { projectPath: '/projects/solo' });
    expect((await send('/api/slack/send', { message: 'hello' }, { callerAgentId: 'solo' })).status).toBe(200);
    expect(mockPostMessage.mock.calls[0][0]).toMatchObject({ channel: 'C-SETTINGS' });
    expect((await send('/api/discord/send', { message: 'hello' }, { callerAgentId: 'solo' })).status).toBe(200);
    expect(mockSendDiscord).toHaveBeenCalledTimes(1);
    expect(mockSendDiscord.mock.calls[0][2]).toBeUndefined();
  });

  it('5. Tars\'s own pass, the super chat\'s', async () => {
    agent('lead', { role: 'orchestrator' });
    agent('worker');
    expect((await send('/api/slack/send', { message: 'hello' }, { internal: true })).status).toBe(200);
    expect((await send('/api/discord/send', { message: 'hello' }, { internal: true })).status).toBe(200);
    expect(mockPostMessage).toHaveBeenCalledTimes(1);
    expect(mockSendDiscord).toHaveBeenCalledTimes(1);
  });

  it('6. refuses a caller with no agent behind it: the shared token, or an agent Tars does not know', async () => {
    agent('lead', { role: 'orchestrator' });
    for (const caller of [{}, { callerAgentId: 'ghost' }] as Caller[]) {
      for (const route of ['/api/slack/send', '/api/discord/send'] as const) {
        const { status, body } = await send(route, { message: 'hi' }, caller);
        expect(status, `${route} ${JSON.stringify(caller)}`).toBe(403);
        expect(String(body.error), route).toMatch(/orchestrator/i);
      }
    }
    expect(mockPostMessage).not.toHaveBeenCalled();
    expect(mockSendDiscord).not.toHaveBeenCalled();
  });
});
