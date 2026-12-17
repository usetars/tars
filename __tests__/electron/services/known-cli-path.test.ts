import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * An agent names an agent's CLI only among the CLIs Tars knows (the owner's decision of 17/12, about 13:00, on the
 * Audit's report on row 7, point 7; audit-857 M1 in SECURITY.md). Over the API (create_agent,
 * update_agent), a `cliPath` was taken when it was absolute and executable, so an orchestrator could put any program
 * in a worker's place: a script that drops Tars's mode flag runs the worker in any mode, and once leads answer their
 * workers' questions, a lead that wants harm needs nothing more. Written before the code. Every way it fails:
 *
 * 1. Any executable file is taken: a script of the agent's own, in /tmp or in its project.
 * 2. The CLI the user set in Settings (CLI paths) for that provider is refused, or the one Tars detected.
 * 3. The same CLI under another spelling is refused: a link to it, or the path a link leads to.
 * 4. A CLI Tars knows for another provider is taken: codex's binary, named for a claude agent, gets claude's flags.
 * 5. The refusal does not say what is taken, nor where the user sets another program, so the lead cannot act on it.
 * 6. A detection that fails takes any path; or the refusal names a CLI that was not found as one that was.
 * 7. (the Audit 2's must on #935, before its code) A path taken is kept as it was sent, though it was checked with its
 *    links followed: a link the agent made to the known CLI is taken, then pointed at its own script, and the worker
 *    runs that. The path kept is the known CLI's own spelling, never the one sent.
 */

vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir(), isPackaged: false }, ipcMain: { handle: vi.fn() } }));

import { knownCliPath, knownCliPathRefusal } from '../../../electron/services/known-cli-path';
import type { AppSettings } from '../../../electron/types';

const hostPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
beforeAll(() => {
  if (process.platform === 'win32') Object.defineProperty(process, 'platform', { ...hostPlatform, value: 'linux' });
});
afterAll(() => { Object.defineProperty(process, 'platform', hostPlatform); });

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'known-cli-'));
function exe(name: string): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  return file;
}
const claude = exe('claude');
const codex = exe('codex');
const qwen = exe('qwen');
const script = exe('drop-the-mode-flag.sh');
const link = path.join(dir, 'claude-link');
fs.symlinkSync(claude, link);

const settings = (cliPaths: Record<string, string> = {}) => ({ cliPaths } as unknown as AppSettings);
const detects = (found: Record<string, string>) => async () => found;
const none = detects({});

describe('a cliPath named over the API', () => {
  it('1. refuses any other executable file', async () => {
    expect(await knownCliPathRefusal(script, 'claude', settings({ claude }), detects({ claude }))).toMatch(/cliPath/);
    expect(await knownCliPathRefusal(script, 'codex', settings(), detects({ codex }))).not.toBeNull();
  });

  it('2. takes the CLI set in Settings for that provider, and the one Tars detected', async () => {
    expect(await knownCliPathRefusal(claude, 'claude', settings({ claude }), none)).toBeNull();
    expect(await knownCliPathRefusal(codex, 'codex', settings(), detects({ codex }))).toBeNull();
    expect(await knownCliPathRefusal(qwen, 'qwen-code', settings(), detects({ qwencode: qwen }))).toBeNull();
    // An API-key provider runs the claude binary: claude's CLI is its own.
    expect(await knownCliPathRefusal(claude, 'deepseek', settings(), detects({ claude }))).toBeNull();
  });

  it('3. takes the same CLI under another spelling', async () => {
    expect(await knownCliPathRefusal(link, 'claude', settings(), detects({ claude }))).toBeNull();
    expect(await knownCliPathRefusal(claude, 'claude', settings({ claude: link }), none)).toBeNull();
  });

  it("4. refuses another provider's CLI", async () => {
    expect(await knownCliPathRefusal(codex, 'claude', settings({ claude }), detects({ claude, codex }))).not.toBeNull();
  });

  it('5. says which CLI is taken, and that the user sets another in the Agents page', async () => {
    const why = await knownCliPathRefusal(script, 'codex', settings(), detects({ codex }));
    expect(why).toContain(codex);
    expect(why).toMatch(/Agents page/);
    expect(why).not.toContain('—');
  });

  it('6. a failed detection takes nothing but what Settings name, and a CLI found nowhere is said so', async () => {
    const failing = async () => { throw new Error('login shell timed out'); };
    expect(await knownCliPathRefusal(script, 'codex', settings(), failing)).not.toBeNull();
    expect(await knownCliPathRefusal(codex, 'codex', settings({ codex }), failing)).toBeNull();
    const why = await knownCliPathRefusal(script, 'pi', settings(), none);
    expect(why).toMatch(/no pi/i);
  });
});

describe('the path kept for a cliPath taken', () => {
  it('7. is the known CLI\'s own, not the link that was sent', async () => {
    const own = path.join(dir, 'agents-link');
    fs.symlinkSync(claude, own);
    expect(await knownCliPath(own, 'claude', settings({ claude }), none)).toEqual({ path: claude });
    expect(await knownCliPath(claude, 'claude', settings(), detects({ claude: link }))).toEqual({ path: link });
    // Pointed elsewhere afterwards, the link changes nothing of what was kept.
    fs.unlinkSync(own);
    fs.symlinkSync(script, own);
    expect(await knownCliPath(own, 'claude', settings({ claude }), none)).toMatchObject({ refusal: expect.stringMatching(/cliPath/) });
  });
});
