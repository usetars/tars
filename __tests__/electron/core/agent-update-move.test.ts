import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * An agent moved from one CLI to another (BAC-906 line 11), through updateAgent, the one way in for the window
 * (agent:update) and for an orchestrator (update_agent). Written before the code. Every way it fails:
 *
 * 1. The model of the CLI it leaves follows it into the new one, for a move that names no model: from Claude Code on
 *    `opus` to codex, `codex --model 'opus'` fails its first turn, and the task that waited for the agent is not done.
 *    So too to Qwen Code (`-m opus`), OpenCode and pi. (Today's two callers each name one: the window its dialog's,
 *    update_agent's route null. The rule is updateAgent's own, for both.)
 * 2. A model the new CLI does list is dropped all the same: an agent moved between two CLIs that both offer it
 *    (OpenCode and pi, the same provider/model ids) starts on the default instead of the model it ran on.
 * 3. A model given with the move is not the one taken.
 * 4. On an inference endpoint, a move between two of its harnesses drops the endpoint's model, which is the
 *    endpoint's and not the CLI's: the move is then refused, the endpoint listing no model "".
 * 5. The rule that a new CLI starts a new conversation is kept by update_agent's route alone: moved in the window
 *    (agent:update), the first start of the run resumes the last session on record, which is another CLI's or one the
 *    CLI had before the agent left it (Claude Code, then codex, then Claude Code again: its old conversation).
 * 6. A move between two providers of the same binary (Claude Code to an API-key provider that runs the claude
 *    binary) stops resuming the conversation the binary can continue.
 * 7. An agent asleep and moved wakes on the conversation of the CLI it slept in.
 */

vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir(), getAppPath: () => process.cwd(), isPackaged: false }, BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('node-pty', () => ({ spawn: vi.fn() }));

import { updateAgent } from '../../../electron/core/agent-update';
import { agents } from '../../../electron/core/agent-manager';
import { nextStartResumes, resetResumeTracking, resumeOnNextStart } from '../../../electron/utils/resume-session';
import { transcriptPath } from '../../../electron/utils/resume-session';
import type { AgentStatus, AppSettings } from '../../../electron/types';

const SESSION = '0b5ee1c1-7d0e-4c8e-9a51-6f3a2b1c0d9e';

function agentOn(provider: string, model?: string, extra: Partial<AgentStatus> = {}): AgentStatus {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'move-'));
  const agent = {
    id: `a-${Math.random().toString(36).slice(2, 10)}`, name: 'Mover', provider, status: 'idle', projectPath: project,
    skills: [], output: [], lastActivity: '', permissionMode: 'bypass', ...(model ? { model } : {}), ...extra,
  } as unknown as AgentStatus;
  agents.set(agent.id, agent);
  return agent;
}

/** Claude Code's transcript of SESSION for this agent's project, as Claude Code writes it. */
function claudeTranscript(agent: AgentStatus): void {
  const file = transcriptPath(agent.projectPath, SESSION);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '');
}

beforeEach(() => {
  agents.clear();
  resetResumeTracking();
});

describe('the model on a move to another CLI', () => {
  it.each([
    ['claude', 'opus', 'codex'],
    ['claude', 'opus', 'qwen-code'],
    ['codex', 'gpt-6-luna', 'opencode'],
    ['qwen-code', 'qwen3-coder-plus', 'pi'],
    ['claude', 'sonnet', 'antigravity'],
    ['claude', 'sonnet', 'omp'],
  ])('1. %s on %s moved to %s without a model starts on the new CLI\'s own', async (from, model, to) => {
    const agent = agentOn(from, model);
    const moved = await updateAgent({ id: agent.id, provider: to as AgentStatus['provider'] });
    expect(moved).toMatchObject({ success: true });
    expect(agent.provider).toBe(to);
    expect(agent.model).toBeUndefined();
  });

  it('2. a model the new CLI lists too is kept', async () => {
    const agent = agentOn('opencode', 'anthropic/claude-sonnet-4-20250514');
    await updateAgent({ id: agent.id, provider: 'pi' });
    expect(agent.model).toBe('anthropic/claude-sonnet-4-20250514');
  });

  it('3. a model given with the move is the one taken', async () => {
    const agent = agentOn('claude', 'opus');
    await updateAgent({ id: agent.id, provider: 'codex', model: 'gpt-6-sol' });
    expect(agent.model).toBe('gpt-6-sol');
  });

  it('4. on an endpoint, its model stays across a move between its harnesses', async () => {
    const endpoint = { id: 'ep-0a1b2c', name: 'Host', baseUrl: 'http://127.0.0.1:9/v1', approved: true, approvedBaseUrl: 'http://127.0.0.1:9/v1', models: ['local-coder'] };
    const settings = { inferenceEndpoints: [endpoint] } as unknown as AppSettings;
    const agent = agentOn('codex', 'local-coder', { endpointId: 'ep-0a1b2c' } as Partial<AgentStatus>);
    const moved = await updateAgent({ id: agent.id, provider: 'pi' }, { settings });
    expect(moved).toMatchObject({ success: true });
    expect(agent.model).toBe('local-coder');
  });
});

describe('the conversation on a move to another CLI', () => {
  it('5. the window\'s move starts the new CLI on a new conversation, even back to the CLI it had before', async () => {
    const agent = agentOn('claude', undefined, { resumableSessionId: SESSION });
    claudeTranscript(agent);
    expect(nextStartResumes(agent)).toBe(true);
    await updateAgent({ id: agent.id, provider: 'codex' });
    await updateAgent({ id: agent.id, provider: 'claude' });
    expect(nextStartResumes(agent)).toBe(false);
  });

  it('6. a move between providers of the claude binary keeps the conversation it can continue', async () => {
    const agent = agentOn('claude', undefined, { resumableSessionId: SESSION });
    claudeTranscript(agent);
    await updateAgent({ id: agent.id, provider: 'deepseek' });
    expect(nextStartResumes(agent)).toBe(true);
  });

  it('7. an agent asleep and moved wakes on a new conversation', async () => {
    const agent = agentOn('claude', undefined, { resumableSessionId: SESSION, status: 'asleep' } as Partial<AgentStatus>);
    claudeTranscript(agent);
    resumeOnNextStart(agent.id);
    await updateAgent({ id: agent.id, provider: 'qwen-code' });
    await updateAgent({ id: agent.id, provider: 'claude' });
    expect(nextStartResumes(agent)).toBe(false);
  });
});
