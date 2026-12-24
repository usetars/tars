import { beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';

import { roleToolFlags } from '../../../electron/providers/cli-provider';
import { getAllProviders, getProvider } from '../../../electron/providers';
import { posixWords } from '../../../electron/platform/posix-words';

/**
 * A project with a CLAUDE.md and an AGENTS.md, on Claude Code (BAC-1071). Left to itself Claude Code reads the AGENTS.md
 * only where no CLAUDE.md is, so an agent lost every rule written in it. Its own option makes it read both, each once
 * (measured on 2.1.354; 2.1.276, which reads no AGENTS.md, takes it without a word). Tars gives it on the command line.
 *
 * The ways it fails, written before the code (2026-12-22):
 * 1. A worker's or an orchestrator's claude starts without the option, on one of the providers that run the binary.
 * 2. The user's own choice, in their Claude Code settings, is overridden: a setting on the command line outranks it.
 * 3. A second --settings on a worker's line: only one is read, and its door to other sessions opens again.
 * 4. A settings file that is absent, or says nothing of it, is taken for a choice; one Tars cannot read (broken, a pipe)
 *    is not taken for one, or holds the main process.
 * 5. The JSON is split or altered by the shell, or by Windows's reading of the same line.
 * 6. Something is written into the user's settings.
 * 7. Tars's own one-shot claude, which works in no project, is handed it too.
 * 8. (the Audit of #1015, before its code) Claude Code 2.1.277 to 2.1.284 knows the option as `agents-md@builtin` and
 *    ignores the other name: the AGENTS.md is lost there without a word. Both names are given, with one value; and the
 *    user's own choice, under either name, stays.
 */

const NAMES = ['cc-plugin-agents-md@builtin', 'agents-md@builtin'];
const OPTION = { pluginConfigs: Object.fromEntries(NAMES.map(n => [n, { options: { instructionFiles: 'claude-md-and-agents-md' } }])) };
const DOOR = { crossSessionInbound: 'refuse' };
const settingsFile = () => path.join(os.homedir(), '.claude', 'settings.json');

/** Every --settings of a line, read as JSON. */
const settingsOf = (words: string[]) => words.flatMap((w, i) => (w === '--settings' ? [JSON.parse(words[i + 1]) as unknown] : []));
const lineOf = (orchestratorMode: boolean) => settingsOf(posixWords(`'claude'${roleToolFlags(orchestratorMode)}`));

beforeEach(() => {
  fs.rmSync(settingsFile(), { force: true });
  fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
});

describe('both of a project\'s instruction files', () => {
  it('1, 3, 5. every provider of the claude binary, a worker\'s in the one --settings that shuts its door', () => {
    const providers = getAllProviders().filter(p => p.binaryName === 'claude');
    expect(providers.length).toBeGreaterThanOrEqual(14);
    for (const provider of providers) {
      const params = { binaryPath: 'claude', prompt: 'Fix the build', permissionMode: 'bypass' as const };
      expect(settingsOf(posixWords(provider.buildInteractiveCommand({ ...params, orchestratorMode: false }))), provider.id).toEqual([{ ...DOOR, ...OPTION }]);
      expect(settingsOf(posixWords(provider.buildInteractiveCommand({ ...params, orchestratorMode: true }))), provider.id).toEqual([OPTION]);
    }
  });

  it.skipIf(process.platform === 'win32')('5. a shell reads the same words', () => {
    for (const orchestrator of [true, false]) {
      const words = execFileSync('/bin/sh', ['-c', `printf '%s\\n' ${roleToolFlags(orchestrator)}`], { encoding: 'utf-8' }).split('\n').slice(0, -1);
      expect(words).toEqual(posixWords(roleToolFlags(orchestrator)));
    }
  });

  it('2, 8. the user\'s own choice stays, whatever it is, under either name', () => {
    for (const name of NAMES) for (const instructionFiles of ['claude-md', 'claude-md-or-agents-md', 'managed-only', 'claude-md-and-agents-md']) {
      fs.writeFileSync(settingsFile(), JSON.stringify({ pluginConfigs: { [name]: { options: { instructionFiles } } } }));
      expect(lineOf(false)).toEqual([DOOR]);
      expect(lineOf(true)).toEqual([]);
    }
  });

  it('4. no file, or one that says nothing of it, is no choice', () => {
    expect(lineOf(true)).toEqual([OPTION]);
    for (const said of [{}, { model: 'opus' }, { pluginConfigs: {} }, { pluginConfigs: { 'other@x': { options: { instructionFiles: 'claude-md' } } } }]) {
      fs.writeFileSync(settingsFile(), JSON.stringify(said));
      expect(lineOf(true), JSON.stringify(said)).toEqual([OPTION]);
    }
  });

  it('4. a file Tars cannot read may hold one: nothing is written over it', () => {
    fs.writeFileSync(settingsFile(), '{ not json');
    expect(lineOf(true)).toEqual([]);
    expect(lineOf(false)).toEqual([DOOR]);
  });

  it.skipIf(process.platform === 'win32')('4. a pipe in its place does not hold the main process', () => {
    execFileSync('mkfifo', [settingsFile()]);
    // Something to read after 2 s, so a blocking read fails the test instead of hanging it.
    execFileSync('/bin/sh', ['-c', `(sleep 2; echo '{}' > '${settingsFile()}') >/dev/null 2>&1 &`]);
    const t0 = Date.now();
    expect(lineOf(true)).toEqual([]);
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it('6, 7. nothing is written, and the one-shot claude keeps its door alone', () => {
    fs.writeFileSync(settingsFile(), '{"model":"opus"}');
    lineOf(true); lineOf(false);
    expect(fs.readFileSync(settingsFile(), 'utf-8')).toBe('{"model":"opus"}');
    expect(settingsOf(posixWords(getProvider('claude').buildOneShotCommand({ binaryPath: 'claude', prompt: 'x', model: 'haiku' })))).toEqual([DOOR]);
  });
});
