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
 *    writes it.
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

let manager: typeof import('../../../electron/core/agent-manager');
let bootstrapText: typeof import('../../../electron/services/agent-guide').bootstrapText;

beforeEach(async () => {
  vi.resetModules();
  const { resumeNote } = await import('../../../electron/services/crash-resume');
  const note = resumeNote({ stoppedAt: Date.UTC(2026, 9, 31, 5, 24), cut: { kind: 'no-reply' }, tmpDir: '/tmp/x', delegations: [{ name: 'Worker', resumed: true }] });
  const agent = (id: string, savedPrompt?: string) => ({ id, name: id, status: 'idle', provider: 'claude', projectPath: os.homedir(), skills: [], lastActivity: '', savedPrompt });
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify({ version: 4, savedAt: '2026-12-26T00:00:00.000Z', agents: [agent('noted', note), agent('qa', OWN), agent('none')] }));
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

  it('N3: a role somebody wrote stays', () => {
    expect(bootstrapText(manager.agents.get('qa')!)).toContain(OWN);
    expect(manager.agents.get('none')!.savedPrompt).toBeUndefined();
  });
});
