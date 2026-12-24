// What was written in New agent or New team, kept while "Your agents" is open (3.0.0; frame 18.51). How it fails, written
// before the code:
// 1. The name, the task, the project, the team's roster or its brief is gone once the programs were looked at.
// 2. It is given once and lost: React runs an opening twice in development, and the second one finds the form empty.
// 3. It comes back after the agent was made, or after the form was closed: the next agent opens on another one's task.
// 4. "Add an orchestrator" opens on the name and the task of an agent, or New agent on an orchestrator's.
import { beforeEach, describe, expect, it } from 'vitest';
import { newAgentDraft, type NewAgentDraft } from '../../src/lib/new-agent-draft';

const DRAFT: NewAgentDraft = {
  orchestrator: false, name: 'Billing Notes', prompt: 'Write the credit note guide', projectPath: '/work/shop', brief: 'Ship it',
  team: { id: 'team-1', members: [{ name: 'Lead', provider: 'claude' }] as never, selected: [0] },
};

describe('the draft of a new agent', () => {
  beforeEach(() => newAgentDraft.drop());

  it('is there whole, however often it is read (1, 2)', () => {
    newAgentDraft.keep(DRAFT);
    expect(newAgentDraft.read(false)).toEqual(DRAFT);
    expect(newAgentDraft.read(false)).toEqual(DRAFT);
  });

  it('is gone once dropped (3)', () => {
    newAgentDraft.keep(DRAFT);
    newAgentDraft.drop();
    expect(newAgentDraft.read(false)).toBe(null);
  });

  it('is given to the same form alone (4)', () => {
    newAgentDraft.keep(DRAFT);
    expect(newAgentDraft.read(true)).toBe(null);
    newAgentDraft.keep({ ...DRAFT, orchestrator: true });
    expect(newAgentDraft.read(false)).toBe(null);
    expect(newAgentDraft.read(true)?.name).toBe('Billing Notes');
  });
});
