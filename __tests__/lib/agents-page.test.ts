import { describe, it, expect } from 'vitest';
import { agentsLine, detailTabs, filterCounts, instructionsFile, keepAgent, teamByState } from '../../src/lib/agents-page';
import type { AgentStatus } from '../../src/types/electron';

/**
 * What the Agents page says and keeps (src/lib/agents-page.ts). Frame: 7.35 of design/b/agents.pen. Written before the
 * code. How it can fail:
 * 1. the line over the title counts who asks among who works, or says "1 agents", "1 projects" or "1 ask you";
 * 2. a project saved with a slash at its end counts twice;
 * 3. an agent is under no filter, or under two: one that wakes, one whose CLI rests at its prompt (`waiting`);
 * 4. a filter's count is not the number of rows it shows once a project is picked;
 * 5. the field finds nothing by branch, minds the case, or spaces alone hide every agent;
 * 6. the detail of a codex agent opens CLAUDE.md, which codex does not read, or opens nothing while a file is there;
 *    a file of that name deeper in the project passes for the project's own;
 * 7. an orchestrator has no Team, or a worker has one;
 * 8. the team lists the orchestrator itself or another project's agents, leaves out one that asks, or shows a state
 *    nobody is in.
 */

const agent = (o: Partial<AgentStatus>): AgentStatus => ({
  id: o.name ?? 'a', name: 'A', status: 'idle', projectPath: '/p/atlas', skills: [], output: [], lastActivity: '', ...o,
} as AgentStatus);

const FLEET = [
  agent({ id: 'orion', name: 'Orion', role: 'orchestrator', status: 'running', branchName: 'main' }),
  agent({ id: 'fe', name: 'Frontend', status: 'waiting', waitingOn: { kind: 'permission' } as AgentStatus['waitingOn'], branchName: 'Inbox' }),
  agent({ id: 'be', name: 'Backend', status: 'waiting', restSince: '2026-12-23T08:00:00.000Z' }),
  agent({ id: 'qa', name: 'QA', status: 'asleep' }),
  agent({ id: 'wk', name: 'Waker', status: 'idle', waking: { by: 'you' } as unknown as AgentStatus['waking'] }),
  agent({ id: 'ld', name: 'Ledger', status: 'stopped', projectPath: '/p/pier/' }),
  agent({ id: 'dc', name: 'Docs', status: 'error', projectPath: '/p/pier' }),
];

describe('the line over the title', () => {
  it('counts who works, who asks, the agents and their projects once each', () => {
    expect(agentsLine(FLEET)).toBe('1 at work · 1 asks you · 7 agents in 2 projects');
  });
  it('says one and many, and nothing of what is not there', () => {
    expect(agentsLine([FLEET[3]])).toBe('1 agent in 1 project');
    expect(agentsLine([FLEET[1], { ...FLEET[1], id: 'fe2' }])).toBe('2 ask you · 2 agents in 1 project');
    expect(agentsLine([])).toBe('0 agents');
  });
});

describe('the filters', () => {
  it('put every agent under one filter, a waking one and one at its prompt under Idle', () => {
    expect(filterCounts(FLEET, null)).toEqual({ all: 7, working: 1, asks: 1, rest: 2, asleep: 1, stopped: 1, error: 1 });
  });
  it('count what they show in the project picked', () => {
    const counts = filterCounts(FLEET, '/p/pier');
    expect(counts).toEqual({ all: 2, working: 0, asks: 0, rest: 0, asleep: 0, stopped: 1, error: 1 });
    expect(FLEET.filter(a => keepAgent(a, { project: '/p/pier', state: 'stopped', query: '' })).map(a => a.id)).toEqual(['ld']);
  });
  it('find by name and by branch, whatever the case, and spaces alone hide nobody', () => {
    const found = (query: string) => FLEET.filter(a => keepAgent(a, { project: null, state: 'all', query })).map(a => a.id);
    expect(found('inbox')).toEqual(['fe']);
    expect(found(' ORION ')).toEqual(['orion']);
    expect(found('   ')).toHaveLength(7);
    expect(found('atlas')).toEqual([]);
  });
});

describe('the detail', () => {
  it('opens the instructions the agent reads, at the top of its project', () => {
    const files = ['docs/CLAUDE.md', 'AGENTS.md', 'CLAUDE.md', 'GEMINI.md'];
    expect(instructionsFile(files, 'claude')).toBe('CLAUDE.md');
    expect(instructionsFile(files, 'deepseek')).toBe('CLAUDE.md');
    expect(instructionsFile(files, 'codex')).toBe('AGENTS.md');
    expect(instructionsFile(files, 'gemini')).toBe('GEMINI.md');
    expect(instructionsFile(['AGENTS.md'], 'claude')).toBe('AGENTS.md');
    expect(instructionsFile(['docs/CLAUDE.md'], 'claude')).toBeNull();
    expect(instructionsFile(['CLAUDE.md'], 'codex')).toBeNull();
  });
  it('gives the team to an orchestrator, the skills to the others', () => {
    expect(detailTabs(FLEET[0])).toEqual(['team', 'git', 'memory', 'approvals']);
    expect(detailTabs(FLEET[1])).toEqual(['git', 'memory', 'skills', 'approvals']);
  });
  it('lists the project\'s other agents by state, who asks with who works, and no empty state', () => {
    expect(teamByState(FLEET, FLEET[0]).map(g => [g.word, g.agents.map(a => a.id)])).toEqual([
      ['Working', ['fe']], ['Idle', ['be', 'wk']], ['Asleep', ['qa']],
    ]);
    const lead = agent({ id: 'lead', role: 'orchestrator', projectPath: '/p/pier' });
    expect(teamByState([...FLEET, lead], lead).map(g => [g.word, g.agents.map(a => a.id)])).toEqual([['Stopped', ['ld']], ['Error', ['dc']]]);
  });
});
