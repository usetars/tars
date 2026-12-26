/**
 * The note an agent is resumed with after Tars stopped abruptly is said once (BAC-1253). Until 2.0.7 it was also
 * written as the agent's role, which every session start shows again ("## Your role" in the bootstrap), a summary of
 * the conversation included: the agent reads of a new stop each time. 2.0.7 no longer writes it, and left what was
 * there. It goes when the agents are loaded (electron/core/agent-manager.ts).
 *
 * How it fails, written before the code:
 * N1 an agent whose role is that note reads it at every session start;
 * N2 it goes from memory only: agents.json keeps it, and the next version reads it again;
 * N3 a role somebody wrote goes with it, one that speaks of an abrupt stop included;
 * N4 the note's words change and the roles that hold it are no longer known: the test makes it with the code that
 *    writes it;
 * N5 what somebody wrote around the note, in the agent's edit form, goes with it: under it, over it, or after it on
 *    its line; or a word of it changes.
 */
import '../../setup/throwaway-home';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir(), getAppPath: () => os.tmpdir(), getVersion: () => '2.1.3' },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: () => undefined, on: () => undefined },
}));

const FILE = path.join(os.homedir(), '.tars', 'agents.json');
const OWN = 'You are QA. When Tars stopped abruptly at night, check the runs first.';

const AROUND = {
  under: ['', '\n\nYou are QA.\n  Keep the runs short.\n'],
  over: ['You are QA.\r\n\r\n', ''],
  both: ['You are QA.\n', '\nKeep the runs short.'],
  after: ['', ' You are QA.'],
} as const;
/** What is left of each: the note's line gone, every other character as it was. */
const LEFT = {
  under: '\nYou are QA.\n  Keep the runs short.\n',
  over: 'You are QA.\r\n\r\n',
  both: 'You are QA.\nKeep the runs short.',
  after: 'You are QA.',
} as const;
const KINDS = Object.keys(AROUND) as Array<keyof typeof AROUND>;

let manager: typeof import('../../../electron/core/agent-manager');
let bootstrapText: typeof import('../../../electron/services/agent-guide').bootstrapText;

beforeEach(async () => {
  vi.resetModules();
  const { resumeNote } = await import('../../../electron/services/crash-resume');
  const note = resumeNote({ stoppedAt: Date.UTC(2026, 9, 31, 5, 24), cut: { kind: 'no-reply' }, tmpDir: '/tmp/x', delegations: [{ name: 'Worker', resumed: true }] });
  const alone = resumeNote({ stoppedAt: Date.UTC(2026, 9, 31, 5, 24), cut: { kind: 'tool', tool: 'Bash' }, delegations: [] });
  const agent = (id: string, savedPrompt?: string) => ({ id, name: id, status: 'idle', provider: 'claude', projectPath: os.homedir(), skills: [], lastActivity: '', savedPrompt });
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify({ version: 4, savedAt: '2026-12-26T00:00:00.000Z', agents: [agent('noted', note), agent('qa', OWN), agent('none'), agent('blank', `\n${alone}\n`),
    ...KINDS.flatMap(kind => [note, alone].map((n, i) => agent(`${kind}-${i}`, AROUND[kind][0] + n + AROUND[kind][1])))] }));
  manager = await import('../../../electron/core/agent-manager');
  ({ bootstrapText } = await import('../../../electron/services/agent-guide'));
  manager.loadAgents();
});

describe('a role that is the note of an abrupt stop', () => {
  it('N1 and N4: is not shown at a session start', () => {
    const text = bootstrapText(manager.agents.get('noted')!);
    expect(text).toContain('noted');
    expect(text).not.toContain('stopped abruptly');
    expect(text).not.toContain('## Your role');
  });

  it('N2: and leaves the file at the next save', () => {
    manager.flushAgents();
    const saved = JSON.parse(fs.readFileSync(FILE, 'utf8')).agents as Array<{ id: string; savedPrompt?: string }>;
    expect(saved.find((a) => a.id === 'noted')!.savedPrompt).toBeUndefined();
    expect(saved.find((a) => a.id === 'qa')!.savedPrompt).toBe(OWN);
  });

  it('N1: the note with blank lines around it is no role either', () => {
    expect(manager.agents.get('blank')!.savedPrompt).toBeUndefined();
  });

  it.each(KINDS)('N5: what somebody wrote %s the note stays, word for word', (kind) => {
    for (const i of [0, 1]) expect(manager.agents.get(`${kind}-${i}`)!.savedPrompt).toBe(LEFT[kind]);
  });

  it('N3: a role somebody wrote stays', () => {
    expect(bootstrapText(manager.agents.get('qa')!)).toContain(OWN);
    expect(manager.agents.get('none')!.savedPrompt).toBeUndefined();
  });
});
