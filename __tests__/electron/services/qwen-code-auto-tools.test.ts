import { describe, it, expect, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * The tools of Tars's servers a Qwen Code agent in auto uses without being asked (the owner's orchestrator and the
 * Audit, 2026-12-16). Qwen Code 0.25.2 asks before every tool of an MCP server in `auto-edit`, so an orchestrator
 * stopped at its first delegate_task, with nobody to answer.
 *
 * Every way it can fail, written before the code:
 *  T1. In auto, a tool an orchestrator leads with still asks.
 *  T2. A tool that publishes, deletes, widens rights or spends goes in without being asked; or a whole server does (a
 *      rule with no tool, a star, or `trust`), and with it any tool added later.
 *  T3. A tool added to a server is allowed without anybody choosing it: every tool of the servers' contract is either
 *      on the list here, or asks.
 *  T4. A rule names a tool no server has: a mistyped or renamed one, which asks again without a word.
 *  T5. Another mode gets a rule, or the rules of a launch in auto stay for the next one in another mode.
 *  T6. A server that only goes by the name of one of Tars's, or google-workspace and tasmania, which are registered
 *      through the same call, gets a rule.
 *  T8. memory_write, which every agent is told to use and which takes any project and the gateway's memory, is allowed;
 *      or it asks, and the agent waits for nobody. In auto it is refused, so that the turn goes on; in another mode
 *      nothing is refused.
 *      (2.1.0, BAC-893, written before its code:) since the route writes only in the agent's own project and refuses
 *      the shared memories, memory_write is allowed in auto like the other tools here, and refused nowhere: refused,
 *      a Qwen Code agent in auto could never write the memory every agent is told to keep.
 *  T7. qwen shortens a tool name over 63 characters, and the rule no longer names it.
 */

import { setQwenMcpServer, writeQwenAgentSettings } from '../../../electron/services/qwen-code';

type Contract = Record<string, Array<{ initialize: { serverInfo: { name: string } }; tools: { tools: Array<{ name: string }> } }>>;
const CONTRACT = JSON.parse(fs.readFileSync(path.resolve('__tests__/mcp/contracts/mcp-servers.contract.json'), 'utf8')) as Contract;
/** Every tool of every server, by the name Tars registers the server under. */
const TOOLS = Object.entries(CONTRACT).flatMap(([dir, variants]) => [...new Set(variants.flatMap((v) => v.tools.tools.map((t) => t.name)))]
  .map((tool) => ({ dir, server: variants[0].initialize.serverInfo.name, tool })));

const ALLOWED = [
  'whoami', 'list_agents', 'get_agent', 'get_agent_output', 'agent_queue', 'delegate_task', 'send_message', 'wait_for_agent', 'task_status',
  'task_cancel', 'task_move', 'start_agent', 'stop_agent', 'inbox_read', 'checkpoint', 'ask_user', 'tars_guide', 'owner_words', 'room_read',
  'room_post', 'lesson_record', 'worktree_list', 'worktree_new', 'heavy_slot_take', 'heavy_slot_give_back', 'heavy_slot_status',
  'memory_read', 'memory_search', 'memory_sources', 'memory_write', 'vault_get_document', 'vault_list_documents', 'vault_list_folders', 'vault_search', 'vault_create_document',
  'list_tasks', 'get_task', 'assign_task', 'mark_task_done',
];
const NEVER = /^(x_|twitter_|send_(slack|discord|telegram)$|endpoint_)|(^|_)(delete|remove|prune)(_|$)|^(create_agent|update_agent|relay_owner_words)$/;

let dataDir: string;
let none: string;
const settings = (permissionMode?: 'plan' | 'normal' | 'auto' | 'bypass') => JSON.parse(fs.readFileSync(writeQwenAgentSettings('a1', { systemFile: none, permissionMode }, dataDir), 'utf8'));
const rules = (mode?: Parameters<typeof settings>[0]): string[] => settings(mode).permissions?.allow ?? [];

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-auto-'));
  none = path.join(dataDir, 'no-administrator.json');
  for (const [dir, variants] of Object.entries(CONTRACT)) {
    setQwenMcpServer(variants[0].initialize.serverInfo.name, { command: '/bin/node', args: [`/r/mcp-${dir}/dist/bundle.js`] }, dataDir);
  }
});

describe('the tools a Qwen Code agent in auto is not asked about', () => {
  it('T1, T3, T4. are the chosen ones, each a tool a server has; every other tool of the contract asks', () => {
    const expected = TOOLS.filter((t) => ALLOWED.includes(t.tool)).map((t) => `mcp__${t.server}__${t.tool}`);
    expect(expected).toHaveLength(ALLOWED.length);
    expect([...rules('auto')].sort()).toEqual([...expected].sort());
  });

  it('T2. none publishes, deletes, widens rights or spends, and no server is let through whole', () => {
    const dangerous = TOOLS.filter((t) => NEVER.test(t.tool)).map((t) => t.tool);
    expect(dangerous).toEqual(expect.arrayContaining(['x_post_tweet', 'send_slack', 'send_discord', 'send_telegram', 'remove_agent', 'delete_task',
      'vault_delete_document', 'vault_delete_folder', 'worktree_remove', 'worktree_prune', 'create_agent', 'update_agent', 'endpoint_set_key', 'relay_owner_words', 'twitter_search']));
    for (const rule of rules('auto')) {
      expect(rule).toMatch(/^mcp__[a-z-]+__[a-z_]+$/);
      expect(dangerous, rule).not.toContain(rule.split('__')[2]);
    }
    expect(JSON.stringify(settings('auto').mcpServers)).not.toContain('trust');
  });

  it('T5. in auto alone: nothing in another mode, nor left for the next launch', () => {
    expect(rules('auto').length).toBeGreaterThan(0);
    for (const mode of ['normal', 'plan', 'bypass', undefined] as const) expect(settings(mode).permissions, String(mode)).toBeUndefined();
  });

  it('T8. memory_write is allowed in auto, refused nowhere, and asks in another mode', () => {
    expect(rules('auto')).toContain('mcp__tars-memory__memory_write');
    expect(settings('auto').permissions.deny ?? []).toEqual([]);
    expect(settings('normal').permissions).toBeUndefined();
    setQwenMcpServer('tars-memory', { command: '/bin/other', args: ['/elsewhere/server.js'] }, dataDir);
    expect(rules('auto')).not.toContain('mcp__tars-memory__memory_write');
  });

  it('T6. of Tars\'s own servers alone', () => {
    setQwenMcpServer('google-workspace', { command: 'gws', args: ['mcp'] }, dataDir);
    setQwenMcpServer('tasmania', { command: '/bin/node', args: ['/t/mcp-tasmania/dist/bundle.js'] }, dataDir);
    setQwenMcpServer('claude-mgr-orchestrator', { command: '/bin/other', args: ['/elsewhere/server.js'] }, dataDir);
    setQwenMcpServer('tars-memory', null, dataDir);
    expect([...new Set(rules('auto').map((r) => r.split('__')[1]))].sort()).toEqual(['claude-mgr-kanban', 'claude-mgr-vault']);
  });

  it('T7. each by the name qwen gives the tool, whole up to 63 characters', () => {
    for (const rule of rules('auto')) expect(rule.length, rule).toBeLessThanOrEqual(63);
  });
});
