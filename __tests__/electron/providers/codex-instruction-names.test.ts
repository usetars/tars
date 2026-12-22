import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { codexInstructionArgs, codexInstructionNames } from '../../../electron/providers/codex-cli';
import { CodexProvider } from '../../../electron/providers/codex-provider';

/**
 * A project whose rules are in a CLAUDE.md alone, on codex (BAC-1071). Codex reads AGENTS.md, and another name only when
 * `project_doc_fallback_filenames` gives it; and it cuts a project's files past `project_doc_max_bytes`, 32 KiB by
 * default (measured on 0.178.0). So every codex Tars starts is told of CLAUDE.md, after AGENTS.md, for that run alone.
 *
 * The ways it fails, written before the code (2026-12-22):
 * 1. A project with a CLAUDE.md alone: codex starts with none of its rules, and says nothing.
 * 2. The user's own list of names is lost: a list on the command line replaces the one of the config, so a project whose
 *    rules are in the name they chose loses them. In their config.toml, or in the project's own .codex/config.toml, which
 *    outranks it, whichever folder from the repository's root to the session's holds it.
 * 3. Their list has CLAUDE.md already, and it is given twice, or moved after another.
 * 4. A config codex can read and Tars cannot: a list written over one Tars did not read.
 * 5. A file past 32 KiB is cut; or the limit the user set is replaced.
 * 6. A name with a quote or a backslash reaches codex altered.
 * 7. The options are on no line, or before `resume`, where they do not apply to the session resumed; or after the prompt.
 * 8. Something is written into the user's config.toml.
 */

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tars-codex-names-'));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

let home = '';
let project = '';
let n = 0;
beforeEach(() => {
  home = path.join(root, `h${++n}`);
  project = path.join(root, `p${n}`);
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
});
const config = (text: string, dir = home) => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config.toml'), text);
};
/** The value an option is given, or undefined. */
const given = (args: string[], key: string) => {
  const at = args.findIndex(a => a.startsWith(`${key}=`));
  if (at < 0) return undefined;
  expect(args[at - 1]).toBe('-c');
  return JSON.parse(args[at].slice(key.length + 1)) as unknown;
};
const NAMES = 'project_doc_fallback_filenames';
const BYTES = 'project_doc_max_bytes';

describe('the names codex reads a project\'s rules under', () => {
  it('1, 5. CLAUDE.md after AGENTS.md, and room for a file past 32 KiB', () => {
    const args = codexInstructionArgs(home, project);
    expect(given(args, NAMES)).toEqual(['CLAUDE.md']);
    expect(given(args, BYTES)).toBeGreaterThanOrEqual(64 * 1024);
    expect(args.filter(a => a === '-c')).toHaveLength(2);
  });

  it('2. the user\'s names first, and ours after them', () => {
    config(`model = "gpt-6-sol"\n${NAMES} = ["NOTES.md", "TEAM.md"]\n`);
    expect(given(codexInstructionArgs(home, project), NAMES)).toEqual(['NOTES.md', 'TEAM.md', 'CLAUDE.md']);
  });

  it('2. the project\'s own config outranks the user\'s, the innermost folder first', () => {
    const inner = path.join(project, 'web');
    fs.mkdirSync(inner, { recursive: true });
    config(`${NAMES} = ["NOTES.md"]\n`);
    config(`${NAMES} = ["PROJECT.md"]\n`, path.join(project, '.codex'));
    expect(given(codexInstructionArgs(home, project), NAMES)).toEqual(['PROJECT.md', 'CLAUDE.md']);
    expect(given(codexInstructionArgs(home, inner), NAMES)).toEqual(['PROJECT.md', 'CLAUDE.md']);
    config(`${NAMES} = ["WEB.md"]\n`, path.join(inner, '.codex'));
    expect(given(codexInstructionArgs(home, inner), NAMES)).toEqual(['WEB.md', 'CLAUDE.md']);
    expect(given(codexInstructionArgs(home, project), NAMES)).toEqual(['PROJECT.md', 'CLAUDE.md']);
  });

  it('3. a list that has CLAUDE.md is left as it is', () => {
    config(`${NAMES} = ["CLAUDE.md", "NOTES.md"]\n`);
    expect(given(codexInstructionArgs(home, project), NAMES)).toBeUndefined();
    expect(codexInstructionNames(home, project)).toEqual(['CLAUDE.md', 'NOTES.md']);
  });

  it('4. a config Tars cannot read: no list is written over it, nor a limit', () => {
    config('this is = not [ toml\n');
    expect(codexInstructionArgs(home, project)).toEqual([]);
    expect(codexInstructionNames(home, project)).toBeNull();
  });

  it('5. the limit the user set stays, a lower one too', () => {
    config(`${BYTES} = 1000\n`);
    const args = codexInstructionArgs(home, project);
    expect(given(args, BYTES)).toBeUndefined();
    expect(given(args, NAMES)).toEqual(['CLAUDE.md']);
  });

  it('8. nothing is written', () => {
    codexInstructionArgs(home, project);
    expect(fs.readdirSync(home)).toEqual([]);
    expect(fs.readdirSync(project)).toEqual(['.git']);
  });
});

describe('an agent\'s codex', () => {
  const SESSION = '019a5f3c-1d2e-7f00-8a9b-0c1d2e3f4a5b';
  const PROMPT = 'fix the build';

  it('7, 6. every line carries them whole, after resume and before the prompt', () => {
    config(`${NAMES} = ["it's.md", "a\\\\b.md"]\n`, path.join(project, '.codex'));
    const provider = new CodexProvider();
    for (const params of [{}, { orchestratorMode: true }, { resumeSessionId: SESSION }, { resumeSessionId: SESSION, forkSession: true }]) {
      const line = provider.buildInteractiveCommand({ binaryPath: '/nowhere/codex', prompt: PROMPT, permissionMode: 'normal', workingDir: project, ...params });
      const option = `'${NAMES}=${JSON.stringify(["it's.md", 'a\\b.md', 'CLAUDE.md']).replace(/'/g, "'\\''")}'`;
      const at = line.indexOf(option);
      expect(at, line).toBeGreaterThan(0);
      if (params.resumeSessionId) expect(at).toBeGreaterThan(line.search(/ (resume|fork) /));
      expect(at).toBeLessThan(line.indexOf(`'${PROMPT}'`));
      expect(line).toContain(` -c '${BYTES}=`);
    }
  });
});
